/**
 * One surface: source / state / event in, frame out, synchronously.
 *
 * This is the orchestration the prototype's GenUI.tsx ran inside a React component
 * (runSource, readTree, dispatch, the tick scheduler, the shared-state effect), without
 * React: compile (tolerant while the source arrives, strict when it is finished), load
 * into the guest (by statements, or whole), render, validate against the catalog, keep
 * the identity of what did not change, and stamp the envelope. What the prototype did
 * with setState / flushSync is the FrameResult a call returns; what it did with
 * requestAnimationFrame / setTimeout / IntersectionObserver is the injected host clock,
 * `tick` and `setVisibility`.
 *
 * Every public method is synchronous and returns a FrameResult. None of them throws for
 * something the source, the guest or a receipt did: that is a diagnostic.
 */
import { MAX_DIAGNOSTIC_MESSAGE_CHARS, PRIMITIVES_VERSIONS, PROTOCOL, isPrimitivesVersion } from "@genui/protocol";
import type { JsonValue, ResourceKind, VElement, VNode } from "@genui/protocol";
import type { CellDefinition, CompiledStatement, StreamCompiler } from "@genui/compiler";
import { FinishedStatementError, TickBudget } from "@genui/runtime";
import type { SandboxBlock } from "@genui/runtime";
import { TreeRefs, checkHandlerArguments, eventArgumentsKind, eventTextLimit, isSafeUrl, parseFrameText, shareTree, validateFrame } from "@genui/validator";
import type { ValidatedFrame } from "@genui/validator";
import { collectBindings, staleEventReason } from "./eventValidity";
import type { LiveBindings } from "./eventValidity";
import { FrameGate } from "./frameGate";
import { SharedState, applyOperations, operationsOfWrite, sameJson } from "./sharedOps";
import type { OutRequest, PendingOperation, SharedObject } from "./sharedOps";
import type {
  CompilerApi,
  DispatchInput,
  SessionDropReason,
  DroppedOperation,
  DroppedReason,
  Effect,
  FrameResult,
  GuestRuntimeFactory,
  InertReason,
  ReceiptIdentity,
  RepeatedDiagnostics,
  ResultReceipt,
  SessionDiagnostic,
  SessionDiagnosticPhase,
  StateOperation,
  StateReceipt,
  Surface,
  SurfaceFrame,
  SurfaceOptions,
  SurfaceSchedule,
  SurfaceStatus,
  Visibility,
} from "./types";
import { droppedReasonOf } from "./types";

/** The longest catch-up a host may choose for a resumed clock (ruling 7). */
export const MAX_CATCH_UP_MS = 1000;
/**
 * What this session implements (true) and what it knows of and does NOT implement
 * (false): a capability is never accepted and then ignored. A host may switch an
 * implemented one off with `capabilities: { name: false }`.
 *   sharedState   useSharedState -> proposeState / initState, applyState
 *   reply         raft.reply -> emitAction "reply"
 *   openLink      raft.openLink -> navigate
 *   timers        setTimeout / setInterval / requestAnimationFrame through tick()
 *   useAction, actionResults (a result reaching the program), modules (import / ESM),
 *   reducedMotion useReducedMotion, the frame-callback queue paused: setVisibility({ reducedMotion })
 */
export const SUPPORTED_CAPABILITIES: Readonly<Record<string, boolean>> = { sharedState: true, reply: true, openLink: true, timers: true, reducedMotion: true, useAction: false, actionResults: false, modules: false };

/** The page's budget for guest instances has no room (prepare({ budget })). */
export class BudgetError extends Error {}
/** The host's configuration is not valid (a limit, a budget). Thrown by prepare() and
 *  createSurface(), where the host's own code is: a value is never brought into range
 *  silently, so a host cannot believe a policy is in force that is not. It is not a
 *  diagnostic of a frame: a guest cannot cause it. */
/**
 * The host's configuration is refused; nothing was created. `code` says which kind:
 * "UNSUPPORTED_CAPABILITY" when the host asked for something this session knows it does
 * not have (a primitives version), "INVALID_CONFIGURATION" for a value that is not one.
 */
export class ConfigurationError extends Error {
  readonly code: "INVALID_CONFIGURATION" | "UNSUPPORTED_CAPABILITY";
  constructor(message: string, code: "INVALID_CONFIGURATION" | "UNSUPPORTED_CAPABILITY" = "INVALID_CONFIGURATION") {
    super(message);
    this.name = "ConfigurationError";
    this.code = code;
  }
}

/** A limit's value as the host gave it: finite, an integer where asked, within its range. */
export function checkLimit(name: string, value: unknown, min: number, max: number, integer = true): void {
  if (typeof value !== "number" || !Number.isFinite(value) || (integer && !Number.isInteger(value)) || value < min || value > max) {
    throw new ConfigurationError(`${name} must be ${integer ? "an integer" : "a finite number"} in ${min}..${max}; got ${typeof value === "number" ? String(value) : typeof value}`);
  }
}

const MAX_ID_LENGTH = 200;
const MAX_REMEMBERED_IDS = 256;

export const DEFAULT_LIMITS = {
  memoryBytes: 32 * 1024 * 1024,
  stackBytes: 256 * 1024,
  callBudgetMs: 50,
  maxSourceChars: 262144,
  maxPendingOperations: 32,
  maxPendingRequests: 32,
  maxCatchUpMs: 0,
  maxFrameBytes: 1048576,
} as const;

/** The streaming compiler of the current revision and what it has handed the guest so far. */
interface StreamState {
  compiler: StreamCompiler;
  pending: CompiledStatement[];
  pendingCells: CellDefinition[];
  started: boolean;
  /** The program is loaded whole on every update (it runs top-level statements, or a
   *  finished statement needed a later one). */
  whole: boolean;
  /** With cells: the program turned out to be loaded whole and is compiled without them. */
  plain: boolean;
  lastCode: string | null;
}

/** What one public call gathers. */
interface Call {
  diagnostics: SessionDiagnostic[];
  effects: Effect[];
  /** Operations that lost their overlay in this call. */
  /** With the reason each was dropped for, fixed in drop(). */
  dropped: DroppedOperation[];
  frame: SurfaceFrame | null;
  /** The guest was called: its schedule may have changed. */
  guest: boolean;
  deferred: boolean;
  /** What the guest dropped by origin in this call, reported once each. */
  denied: Set<string>;
  /** Raw requests of the guest during this call, in order. */
  writes: string[];
  replies: string[];
  links: string[];
}

/** Where a guest call came from, for what may leave the sandbox. */
type Origin = "render" | "event" | "timer";

/** The guest's own account of what agent code was running (sandboxRuntime.ts, "origins"). */
const ORIGIN_TEXT: Record<string, string> = {
  render: "a render",
  module: "the module body",
  effect: "an effect (useEffect body or cleanup)",
  timer: "a timer or frame callback",
  none: "code that is not an event handler",
};

/** The node with this id (ids are opaque: compared, never parsed). */
function findNode(tree: readonly VNode[], id: string): VElement | null {
  for (const node of tree) {
    if (typeof node === "string") continue;
    if (node.i === id) return node;
    const inside = findNode(node.c, id);
    if (inside) return inside;
  }
  return null;
}

const firstLine = (e: unknown): string => (e instanceof Error ? e.message : String(e)).split("\n")[0]!.slice(0, MAX_DIAGNOSTIC_MESSAGE_CHARS);

/** The host's copy of a withdrawn edit, as operations (a bounded copy); null when it is not a list of them. */
function draftOf(raw: unknown): StateOperation[] | null {
  if (!Array.isArray(raw) || raw.length > 256) return null;
  const operations: StateOperation[] = [];
  for (const item of raw as unknown[]) {
    const o = item as { op?: unknown; key?: unknown; value?: unknown } | null;
    if (!o || typeof o !== "object" || o.op !== "set" || typeof o.key !== "string") return null;
    operations.push({ op: "set", key: o.key, value: o.value as JsonValue });
  }
  return operations;
}

/** The diagnostic a log line of the guest runtime itself is (phase "timer"), or null. */
const guestLogDiagnostic = (level: string, message: string): "RUNTIME_ERROR" | "TIMERS_DROPPED" | null =>
  level === "error" && message.startsWith("timer callback: ") ? "RUNTIME_ERROR" : level === "warn" && message.startsWith("more than ") ? "TIMERS_DROPPED" : null;

export class SurfaceImpl implements Surface {
  private block: SandboxBlock;
  private readonly limits: { -readonly [K in keyof typeof DEFAULT_LIMITS]: number };
  private readonly incremental: boolean;
  private readonly cells: boolean;
  private readonly idPrefix: string;
  private disposed = false;
  private statusValue: SurfaceStatus = "empty";

  // ---- source ----
  private revision: number | null = null;
  private text = "";
  /** finishSource was called for this revision (whatever came of it). */
  private finished = false;
  private stream: StreamState | null = null;
  private refs: TreeRefs | null = null;
  private wholeTreesOnly = false;
  /** The code that is loaded in the guest, when it was loaded whole by load(); else null. */
  private loadedWhole: string | null = null;
  /** The revision of the program the guest holds. */
  private programRevision = 0;
  /** The frame the surface holds was rendered by the program that is loaded now. */
  private shownLoad = false;
  /** The guest has run agent code (a load was tried). */
  private guestUsed = false;
  /**
   * What agent code this guest instance has executed since it was made: nothing yet
   * (null), nothing but whole loads of one program text (`{ code }`), or anything else
   * ("mixed": statement loads, prefixes, different texts). finishSource may keep an
   * instance only in the `{ code }` case, for exactly that text.
   */
  private executed: { code: string } | "mixed" | null = null;
  /** finishSource failed: the picture on screen stays, nothing of it is live (see `finish`). */
  private finalInvalid = false;
  /** The current revision's stream ended without a completion (abandonSource). */
  private abandoned: "cancelled" | "error" | null = null;
  /** Why the handlers of the tree on screen are not the guest's (`tableIsCurrent` false). */
  private staleWhy: "frame-rejected" | "source-replaced" | "stale-preview" = "frame-rejected";
  /** The picture is of an earlier text of the unfinished revision (FrameResult.stalePreview). */
  private previewStale = false;
  /** A preview update ran the guest in this call. */
  private previewRan = false;
  /** A person's event or a tick reached this guest instance: it is not at its initial baseline any more. */
  private touched = false;
  /** Diagnostics made when the surface was created, handed out with the first call. */
  private creation: SessionDiagnostic[] = [];
  /** The epoch of the guest instance: assigned here, when an instance is created. */
  private runtimeEpoch = 0;
  /** The last frame revision accepted from the current guest instance. */
  private lastGuestFrame = 0;
  private readonly gate: FrameGate<null> | null;

  // ---- frame ----
  private frame: SurfaceFrame | null = null;
  private bindings: LiveBindings | null = null;
  /** The guest's handler table is the one of `frame` (see eventValidity.ts). */
  private tableIsCurrent = false;

  // ---- state and effects ----
  private readonly shared: SharedState;
  /** The shared object the guest holds, as far as the session knows. */
  private guestView: SharedObject;
  /** The strict program of this revision was loaded and rendered: effects may leave. */
  private effectsOpen = false;
  private initSent = false;
  private readonly pendingRequests = new Set<string>();
  /** Ids this surface handed out (the last MAX_REMEMBERED_IDS): one is never used twice. */
  private readonly usedIds = new Set<string>();

  // ---- time ----
  private visibility: Visibility = { visible: true, foreground: true, reducedMotion: false };
  /** host.now() minus the guest's clock: the time the surface spent frozen beyond the catch-up. */
  private clockOffset = 0;
  private frozenAt: number | null = null;
  private sched: { r: boolean; n: number | null } = { r: false, n: null };
  private readonly budget = new TickBudget();
  private pausedReported = false;
  private armedFrame: number | null = null;
  private armedTimer: unknown = null;

  private cur: Call | null = null;

  constructor(
    private readonly options: SurfaceOptions,
    private readonly factory: GuestRuntimeFactory,
    private readonly compiler: CompilerApi,
    /** The default id generator of the prepare() this surface belongs to. */
    private readonly ids: { next(): string | null } = { next: () => null },
  ) {
    const given: Record<string, unknown> = {};
    // A limit left out or undefined is the default; anything else must be a valid value.
    for (const [name, value] of Object.entries(options.limits ?? {})) if (value !== undefined) given[name] = value;
    this.limits = { ...DEFAULT_LIMITS, ...given };
    // DECISIONS-step5 item 12: an invalid limit refuses the surface. Nothing is clamped.
    const max = Number.MAX_SAFE_INTEGER;
    checkLimit("limits.memoryBytes", this.limits.memoryBytes, 1, max);
    checkLimit("limits.stackBytes", this.limits.stackBytes, 1, max);
    checkLimit("limits.callBudgetMs", this.limits.callBudgetMs, 1, max, false);
    checkLimit("limits.maxSourceChars", this.limits.maxSourceChars, 1, max);
    checkLimit("limits.maxPendingOperations", this.limits.maxPendingOperations, 1, max);
    checkLimit("limits.maxPendingRequests", this.limits.maxPendingRequests, 1, max);
    checkLimit("limits.maxFrameBytes", this.limits.maxFrameBytes, 1, max);
    // Ruling 7: the default is no catch-up; a host may choose a bounded one, 0..1000 ms.
    checkLimit("limits.maxCatchUpMs", this.limits.maxCatchUpMs, 0, MAX_CATCH_UP_MS, false);
    if (options.stateSchemaVersion !== undefined) checkLimit("stateSchemaVersion", options.stateSchemaVersion, 1, max);
    if (options.surfaceGeneration !== undefined) checkLimit("surfaceGeneration", options.surfaceGeneration, 0, max);
    // A primitives version nobody here knows is not drawn as another one.
    if (options.primitivesVersion !== undefined && !isPrimitivesVersion(options.primitivesVersion)) {
      throw new ConfigurationError(`primitivesVersion "${String(options.primitivesVersion).slice(0, 60)}" is not known to this session (known: ${PRIMITIVES_VERSIONS.join(", ")})`, "UNSUPPORTED_CAPABILITY");
    }
    // A capability that is asked for and does not exist is said so, not accepted and ignored.
    for (const name of Object.keys(options.capabilities ?? {})) {
      if (options.capabilities![name] === false || options.capabilities![name] === undefined || (Object.hasOwn(SUPPORTED_CAPABILITIES, name) && SUPPORTED_CAPABILITIES[name] === true)) continue;
      this.creation.push({ code: "UNSUPPORTED_CAPABILITY", phase: "engine", message: `the capability "${name.slice(0, 60)}" is not implemented by this session: a program that uses it gets an error` });
    }
    this.incremental = options.compiler?.incremental ?? true;
    this.cells = (options.compiler?.cells ?? false) && this.incremental;
    this.idPrefix = options.idPrefix ?? "gu-";
    this.shared = new SharedState(options.initialState, this.limits.maxPendingOperations);
    this.guestView = {};
    const host = options.host;
    this.block = this.createGuest();
    const policy = options.scheduling;
    this.gate =
      policy && policy.kind === "coalescePerFrame"
        ? new FrameGate<null>(() => {
            if (this.disposed) return;
            const call = this.open();
            this.runPreview();
            host.onFrame?.(this.close(call));
          }, policy.fallbackMs, policy.clock)
        : null;
  }

  /** A guest instance: a QuickJS runtime and context of its own, holding the session's view of the shared state. */
  private createGuest(): SandboxBlock {
    const host = this.options.host;
    const block = this.factory.createGuest(
      Object.keys(this.options.catalog.components),
      {
        onLog: (level, message) => {
          // The guest runtime logs a timer callback that threw, and the timer cap: each is
          // also a diagnostic. It logs one the first time only (repeatedDiagnostics()).
          const kind = guestLogDiagnostic(level, message);
          if (kind) this.report(kind, "timer", message);
          host.log?.(level, message);
        },
        onReply: (text) => void this.cur?.replies.push(text),
        onOpenLink: (url) => void this.cur?.links.push(url),
        onSharedWrite: (json) => void this.cur?.writes.push(json),
        // Ruling 4: only a dispatched, validated event may propose a shared-state write
        // or an action. The guest dropped this one before anything changed; it is named
        // here by its origin and nothing is kept for later.
        onDenied: (what, origin, detail) => {
          const from = ORIGIN_TEXT[origin] ?? ORIGIN_TEXT.none!;
          const message =
            what === "entry"
              ? `the program called the host's entry point ${detail} itself (${origin}): refused; only the host dispatches events, loads, ticks and renders`
              : what === "state"
              ? `shared state write (${detail}) was dropped [origin: ${origin}]: ${from} may change local state only; only an event handler may write shared state`
              : `raft.${what} was dropped [origin: ${origin}]: ${from} may not ask for an action; only an event handler may`;
          if (!this.cur || this.cur.denied.has(message)) return;
          this.cur.denied.add(message);
          this.report("EFFECT_SUPPRESSED", what === "entry" ? "engine" : what === "state" ? "state" : "action", message);
        },
      },
      { now: () => this.guestNow(), memoryLimit: this.limits.memoryBytes, maxStackSize: this.limits.stackBytes, budgetMs: this.limits.callBudgetMs, epoch: ++this.runtimeEpoch },
    );
    this.lastGuestFrame = 0;
    this.touched = false;
    // The host's motion policy is the instance's from its first render (a new context
    // starts without reduction).
    if (this.visibility.reducedMotion) block.setMotion(true);
    // The saved shared state, if there is one: the first render uses it.
    const view = this.shared.view();
    if (this.shared.revision !== 0 || Object.keys(view).length) block.loadShared(JSON.stringify(view));
    this.guestView = view;
    return block;
  }

  /**
   * Throw the guest instance away and start a new one, under a new runtime epoch: no
   * hook state, timer, effect or global of the old one survives. Handlers of the tree
   * on screen stop being live (the tree itself stays until the new instance renders a
   * whole one).
   */
  private resetGuest(): void {
    this.block.dispose();
    this.refs = null;
    this.stream = null;
    this.loadedWhole = null;
    this.shownLoad = false;
    this.tableIsCurrent = false;
    this.staleWhy = "source-replaced";
    this.bindings = null;
    this.guestUsed = false;
    this.executed = null;
    this.sched = { r: false, n: null };
    this.block = this.createGuest();
  }

  // ---- the frame of a call ----------------------------------------------------------

  private open(): Call {
    const call: Call = { diagnostics: [], effects: [], dropped: [], frame: null, guest: false, deferred: false, denied: new Set(), writes: [], replies: [], links: [] };
    if (this.creation.length) call.diagnostics.push(...this.creation.splice(0));
    this.cur = call;
    return call;
  }

  private close(call: Call): FrameResult {
    if (call.guest && !this.disposed) this.readSchedule();
    this.cur = null;
    const result: FrameResult = { changed: call.frame !== null, frame: call.frame, diagnostics: call.diagnostics, effects: call.effects, status: this.statusValue, inert: this.inert() };
    const why = this.inertReason();
    if (why !== null) result.inertReason = why;
    if (this.previewStale && this.statusValue === "preview") result.stalePreview = true;
    const out = this.shared.out;
    if (out?.uncertain && !this.disposed) result.uncertain = { operationId: out.operationId, attempts: out.attempts, withdrawn: out.withdrawn };
    if (call.deferred) result.deferred = true;
    if (call.dropped.length) result.droppedOperations = call.dropped;
    return result;
  }

  private rejected(): FrameResult {
    return {
      changed: false,
      frame: null,
      diagnostics: [{ code: "SURFACE_DISPOSED", phase: "engine", message: `surface ${this.options.surfaceId} is disposed` }],
      effects: [],
      status: "disposed",
      inert: true,
      inertReason: "disposed",
    };
  }

  private report(code: SessionDiagnostic["code"], phase: SessionDiagnosticPhase, message: string, line?: number): void {
    const diagnostic: SessionDiagnostic = { code, phase, message: message.slice(0, MAX_DIAGNOSTIC_MESSAGE_CHARS) };
    if (line !== undefined) diagnostic.line = line;
    this.cur?.diagnostics.push(diagnostic);
  }

  /** A guest call threw. Returns whether it was the time budget. */
  private fail(e: unknown, phase: SessionDiagnosticPhase): boolean {
    const message = firstLine(e);
    const interrupted = (e as { interrupted?: unknown } | null)?.interrupted === true;
    const code = interrupted ? "INTERRUPTED" : /Waiting for the default export|No root component/.test(message) ? "NO_ROOT_COMPONENT" : /UNSUPPORTED_CAPABILITY: /.test(message) ? "UNSUPPORTED_CAPABILITY" : e instanceof BudgetError ? "LIMIT_EXCEEDED" : "RUNTIME_ERROR";
    this.report(code, phase, message, code === "RUNTIME_ERROR" ? this.sourceLineOf(e) : undefined);
    return interrupted;
  }

  /**
   * The line of the source at which a guest error was thrown, when it can be known: the
   * guest's stack names a place in the code (SandboxError.at), the instance runs the
   * strict program of a source loaded whole (`strict`), and the compiler finds the way
   * back. The place is the guest's word (a program can throw any stack): the compiler
   * answers only for a place its code has, with a line the source has.
   */
  private sourceLineOf(e: unknown): number | undefined {
    const at = (e as { at?: { line?: unknown; column?: unknown } } | null)?.at;
    const strict = this.strict;
    if (!at || typeof at.line !== "number" || !strict || strict.block !== this.block || !this.compiler.sourcePositionOf) return undefined;
    try {
      return this.compiler.sourcePositionOf(strict.source, at.line, typeof at.column === "number" ? at.column : undefined)?.line;
    } catch {
      return undefined;
    }
  }
  /** The instance whose program is the strict code of `source`, loaded whole, and nothing since. */
  private strict: { block: SandboxBlock; source: string } | null = null;

  private guest(): SandboxBlock {
    if (this.cur) this.cur.guest = true;
    return this.block;
  }

  // ---- guest frame -> validated frame ------------------------------------------------

  /**
   * A frame from the guest, validated. With references: when the validator says it
   * needs a full snapshot (a part is missing, the frame is not based on the one
   * committed last) the guest is asked for one, once; if that does not validate either,
   * or the surface cannot use references, they are turned off and a whole tree is read.
   * At most two extra renders, and no exception for anything the frame holds.
   */
  private read(text: string): ValidatedFrame {
    const host = this.options.host;
    const base = { idPrefix: this.idPrefix, profile: this.options.profile ?? ("portable/1" as const), ...(this.options.primitivesVersion === undefined ? {} : { primitivesVersion: this.options.primitivesVersion }) };
    // The host's resource resolver, when it has one: without it every remote resource is blocked.
    const options = {
      ...base,
      ...(host.resolveResource ? { resolveResource: (url: string, kind: ResourceKind) => host.resolveResource!(url, kind) } : {}),
      ...(host.resourcePolicy ? { resourcePolicy: host.resourcePolicy } : {}),
      ...(host.publicClasses ? { publicClasses: host.publicClasses } : {}),
    };
    const catalog = this.options.catalog;
    // The frame crosses into the host here: inside the byte quota, then parsed, then validated.
    const validate = (json: string, refs?: TreeRefs): ValidatedFrame => {
      const parsed = parseFrameText(json, this.limits.maxFrameBytes);
      if (parsed.diagnostic) {
        return { tree: [], diagnostics: [parsed.diagnostic], stats: { nodes: 0, droppedProps: 0, droppedEvents: 0, unknownComponents: 0, diagnosticsOmitted: 0, guestDiagnostics: 0, hostDiagnostics: 1 }, envelope: null, rejected: true };
      }
      return validateFrame(parsed.raw, catalog, refs ? { ...options, refs } : options);
    };
    const refs = this.refs;
    if (!refs) return validate(text);
    let valid = validate(text, refs);
    if (valid.needsFullSnapshot) valid = validate(this.guest().render(true), refs);
    if (!valid.needsFullSnapshot && !refs.unsafe) return valid;
    this.wholeTreesOnly = true;
    this.refs = null;
    this.guest().setReferences(false);
    return validate(this.guest().render());
  }

  /**
   * The guest rendered a frame that is not shown (rejected, or lost on the way): its
   * handler table is not the one of the picture on screen any more. The picture stays and
   * is NOT interactive (FrameResult.inert, reason "frame-rejected") until a later valid
   * frame is committed; nothing is retried here and no event is replayed (ruling 13).
   */
  private notShown(): void {
    // A picture that was already not live (the source was replaced) keeps its reason.
    if (this.tableIsCurrent) this.staleWhy = "frame-rejected";
    this.tableIsCurrent = false;
  }

  /** The text received so far compiles strictly: it is a complete program as it stands. */
  private sourceIsComplete(): boolean {
    const known = this.completeness;
    if (known && known.text === this.text) return known.complete;
    let complete = true;
    try {
      this.compiler.compileStrict(this.text);
    } catch {
      complete = false;
    }
    this.completeness = { text: this.text, complete };
    return complete;
  }
  /** The answer of sourceIsComplete() for the text it was asked about last. */
  private completeness: { text: string; complete: boolean } | null = null;

  /** The guest rendered a frame (its JSON text): make it the surface's frame. False: it was not kept. */
  private show(text: string, phase: SessionDiagnosticPhase, preview = false): boolean {
    let valid: ValidatedFrame;
    try {
      valid = this.read(text);
    } catch (e) {
      this.fail(e, phase);
      // A render happened whose tree is not shown: the ids on screen are not the guest's any more.
      this.notShown();
      return false;
    }
    for (const diagnostic of valid.diagnostics) this.cur?.diagnostics.push(diagnostic);
    // Only frames of the current guest instance, in order.
    if (!valid.envelope || valid.envelope.runtimeEpoch !== this.runtimeEpoch || valid.envelope.frameRevision <= this.lastGuestFrame) {
      if (valid.envelope) this.report("INVALID_FRAME", phase, `frame ${valid.envelope.frameRevision} of epoch ${valid.envelope.runtimeEpoch} is not a later frame of epoch ${this.runtimeEpoch}`);
      this.notShown();
      return false;
    }
    this.lastGuestFrame = valid.envelope.frameRevision;
    // A legal frame with an empty root is a visible clearing and is committed like any
    // other, also in a preview: it is not "keep the old picture". The one case that keeps
    // the old tree is a preview whose SOURCE is not a complete program yet (it does not
    // compile strictly as it stands: the root's `return` has not arrived): that empty
    // tree is the compiler's completion, not the program's, and is reported as EMPTY_TREE.
    if (preview && valid.tree.length === 0 && !this.sourceIsComplete()) {
      this.report("EMPTY_TREE", "render", "Nothing to render yet: the source is not a complete program");
      // The earlier picture stays, as an OLD preview (runPreview marks it). The guest did
      // render: its handler table is now the empty tree's. If the picture has handlers,
      // they are not the guest's any more: the picture is read-only until the next frame.
      // (A picture without any binding has nothing a click could reach.)
      if (this.frame && collectBindings(this.frame.tree).size > 0) {
        if (this.tableIsCurrent) this.staleWhy = "stale-preview";
        this.tableIsCurrent = false;
      }
      return false;
    }
    const tree: VNode[] = this.incremental ? shareTree(this.frame?.tree ?? null, valid.tree, this.refs ?? undefined).nodes : valid.tree;
    const envelope: SurfaceFrame["envelope"] = {
      protocol: PROTOCOL,
      surfaceId: this.options.surfaceId,
      sourceRevision: this.programRevision,
      stateRevision: this.shared.revision,
      profile: this.options.profile ?? "portable/1",
      runtimeEpoch: valid.envelope.runtimeEpoch,
      frameRevision: valid.envelope.frameRevision,
    };
    if (this.options.surfaceGeneration !== undefined) envelope.surfaceGeneration = this.options.surfaceGeneration;
    if (valid.envelope.catalogId !== undefined) envelope.catalogId = valid.envelope.catalogId;
    if (valid.envelope.catalogVersion !== undefined) envelope.catalogVersion = valid.envelope.catalogVersion;
    this.frame = { envelope, tree, stats: valid.stats };
    this.bindings = null;
    this.tableIsCurrent = true;
    this.shownLoad = true;
    if (this.cur) this.cur.frame = this.frame;
    return true;
  }

  // ---- what the guest asked of the host ------------------------------------------------

  /**
   * An id for an operation or a request (ruling 5): the host's, or the default
   * `<sessionInstanceId>.<n>`. Null when there is no usable one: no generator at all, a
   * value that is not a short non-empty string, or an id this surface used before. The
   * caller then makes the write / action unavailable; it never falls back to an id that
   * could collide after a reload.
   */
  private newId(kind: "operation" | "request"): string | null {
    const host = this.options.host;
    let id: unknown;
    try {
      id = host.newId ? host.newId(kind) : this.ids.next();
    } catch {
      id = null;
    }
    if (typeof id !== "string" || id === "" || id.length > MAX_ID_LENGTH || this.usedIds.has(id)) return null;
    this.usedIds.add(id);
    if (this.usedIds.size > MAX_REMEMBERED_IDS) this.usedIds.delete(this.usedIds.values().next().value as string);
    return id;
  }

  /** Send the next waiting operation, when none is out. */
  private sendNext(): void {
    const next = this.shared.next(this.effectBase());
    // Built from what was frozen, like a retry: the first send and every later one are the same effect.
    if (next && this.cur) this.cur.effects.push(this.proposal(this.shared.out!));
  }

  /** The proposeState effect of the request that is out, exactly as it first went out:
   *  its envelope (surface identity, the source revision of the program that wrote it),
   *  its id, its expected revision, its body. Nothing is read from the surface's present. */
  private proposal(out: OutRequest): Extract<Effect, { type: "proposeState" }> {
    return { type: "proposeState", ...out.envelope, operationId: out.operationId, baseRevision: out.baseRevision, operations: out.operations.map((o) => ({ ...o })) };
  }

  private effectBase() {
    const base: { surfaceId: string; surfaceGeneration?: number; sourceRevision: number } = { surfaceId: this.options.surfaceId, sourceRevision: this.programRevision };
    if (this.options.surfaceGeneration !== undefined) base.surfaceGeneration = this.options.surfaceGeneration;
    return base;
  }

  /**
   * After a guest call: turn what it asked for into effects, or drop it. `json` is the
   * frame text the call returned; when a shared-state write is dropped the guest is
   * given the session's view back and the frame of that render replaces it.
   *
   *  - Before the strict program of this revision has rendered (streaming preview,
   *    final-invalid): nothing leaves and nothing is kept for later.
   *  - Only a call that is a dispatched event (origin "event") lets anything leave. In a
   *    render (source, state) or a tick nothing leaves: a timer and an effect change
   *    local state only (SPEC section 15, item 4).
   * The guest runtime applies the same rule per piece of agent code (a useEffect body
   * that runs in the render after a click is not the click) and drops such a request
   * before it changes anything (onDenied above). What arrives here from a call that is
   * not an event got past that, so it is checked again by the kind of call, and a write
   * is taken back.
   */
  private settle(origin: Origin, json: string): string {
    const call = this.cur!;
    const off = (name: string): string | null => (this.options.capabilities?.[name] === false ? `the host did not grant "${name}"` : null);
    const why = !this.effectsOpen ? "the source is not finished: interact again when it is" : origin === "render" ? "[origin: render] a render or the module body may not do this" : origin === "timer" ? "[origin: timer] a timer may change local state only" : null;
    let resync = false;
    if (call.writes.length) {
      const operations: StateOperation[] = [];
      for (const write of call.writes) {
        const mapped = operationsOfWrite(this.guestView, write);
        if (!mapped) continue;
        this.guestView = mapped.whole;
        operations.push(...mapped.operations);
      }
      call.writes = [];
      if (operations.length) {
        const keys = operations.map((o) => o.key).join(", ");
        const stateWhy = why ?? off("sharedState");
        if (stateWhy) {
          this.report("EFFECT_SUPPRESSED", "state", `shared state write (${keys}) was not sent: ${stateWhy}`);
          resync = true;
        } else if (this.options.adapters?.state === false) {
          // No host state: the write is NOT accepted into a state of this surface's own.
          this.report("UNSUPPORTED_CAPABILITY", "state", `shared state write (${keys}) was not saved: this surface has no host adapter for shared state (local state still works; nothing was saved or shared)`);
          resync = true;
        } else if (this.shared.full) {
          this.report("STATE_QUEUE_FULL", "state", `shared state write (${keys}) was not taken: ${this.shared.pending.length} operations wait for the host`);
          resync = true;
        } else {
          const operationId = this.newId("operation");
          if (operationId === null) {
            this.report("UNSUPPORTED_CAPABILITY", "state", `shared state write (${keys}) is unavailable: the host gave no unique operation id`);
            resync = true;
          } else {
            // Shown at once; sent now when nothing is out, else when the one that is out is confirmed.
            this.shared.pending.push({ operationId, baseRevision: this.shared.revision, operations, sent: false });
            this.sendNext();
          }
        }
      }
    }
    const actionWhy = why;
    for (const text of call.replies) {
      const replyWhy = actionWhy ?? off("reply");
      if (replyWhy) this.report("EFFECT_SUPPRESSED", "action", `raft.reply was not sent: ${replyWhy}`);
      else if (this.options.adapters?.action === false) this.report("UNSUPPORTED_CAPABILITY", "action", "raft.reply was not sent: this surface has no host adapter for actions (nothing was delivered to anyone)");
      else if (this.pendingRequests.size >= this.limits.maxPendingRequests) this.report("EFFECT_SUPPRESSED", "action", `raft.reply was not sent: ${this.pendingRequests.size} requests wait for a result`);
      else {
        const requestId = this.newId("request");
        if (requestId === null) this.report("UNSUPPORTED_CAPABILITY", "action", "raft.reply is unavailable: the host gave no unique request id");
        else {
          this.pendingRequests.add(requestId);
          // An action always refers to the CONFIRMED state revision, never to an optimistic one.
          call.effects.push({ type: "emitAction", ...this.effectBase(), action: "reply", requestId, expectedStateRevision: this.shared.revision, payload: { text } });
        }
      }
    }
    call.replies = [];
    for (const url of call.links) {
      if (!isSafeUrl(url)) this.report("LINK_BLOCKED", "action", `raft.openLink: not an http(s) URL: ${url}`);
      else if (actionWhy ?? off("openLink")) this.report("EFFECT_SUPPRESSED", "action", `raft.openLink was not sent: ${actionWhy ?? off("openLink")}`);
      else if (this.options.adapters?.navigation === false) this.report("UNSUPPORTED_CAPABILITY", "action", "raft.openLink was not sent: this surface has no host adapter for navigation (nothing was opened)");
      else call.effects.push({ type: "navigate", surfaceId: this.options.surfaceId, url });
    }
    call.links = [];
    if (resync) {
      const again = this.putShared();
      if (again) json = again;
      else if (again === null) {
        // The value was taken back and the render after that failed (ruling 3): the
        // frame that showed the unsaved value is not shown; the old picture stays, inert.
        json = "";
        if (this.frame) this.notShown();
      }
      // What that render asked for is dropped too (once: no loop with an effect that writes on every render).
      if (call.writes.length || call.replies.length || call.links.length) this.report("EFFECT_SUPPRESSED", "state", "a render asked for an effect again: dropped");
      call.writes = [];
      call.replies = [];
      call.links = [];
    }
    return json;
  }

  /** Give the guest the session's view of the shared state. Returns the frame text, "" when
   *  nothing changed, or null when the guest failed (reported). */
  private putShared(): string | null {
    const view = this.shared.view();
    try {
      const json = this.guest().loadShared(JSON.stringify(view));
      this.guestView = view;
      return json;
    } catch (e) {
      this.fail(e, "state");
      return null;
    }
  }

  // ---- source ----------------------------------------------------------------------------

  private startRevision(revision: number, text: string): void {
    this.gate?.cancel();
    // Another source: the closures of the old program are not this program's. A new
    // guest instance, under a new runtime epoch.
    // The old program's unconfirmed writes are not the new program's. What was NOT sent
    // is withdrawn and handed back (droppedOperations): it is never sent under the new
    // source. The one request that IS out keeps its id, envelope and body and still has
    // to be answered (or released by the fence); its overlay goes too, so its late
    // receipt only reconciles the confirmed state: no old value is drawn over the new
    // program, and nothing of the old queue comes back.
    if (this.revision !== null && revision !== this.revision && (this.shared.pending.length > 0 || (this.shared.out && !this.shared.out.withdrawn))) {
      const from = this.revision;
      const sent = this.shared.out && !this.shared.out.withdrawn ? this.shared.out.operationId : null;
      const withdrawn = this.shared.withdrawAll();
      if (withdrawn.length) this.drop(withdrawn, "source-switched", "STATE_CONFLICT", `the source changed from revision ${from} to ${revision}: changes of the previous program that are not confirmed are not carried into the new one${sent ? ` (${sent} was already sent and is still waited for; only its answer is reconciled)` : ""}`);
    }
    // After the withdrawal: the new instance is loaded with the confirmed state alone.
    const hadOverlay = this.cur !== null && this.cur.dropped.length > 0;
    if (this.guestUsed || hadOverlay) this.resetGuest();
    this.revision = revision;
    this.text = text;
    this.finished = false;
    this.stream = null;
    this.effectsOpen = false;
    this.initSent = false;
    this.finalInvalid = false;
    this.abandoned = null;
    this.previewStale = false;
    this.statusValue = this.frame ? "preview" : "empty";
  }

  private tooLarge(length: number): boolean {
    if (length <= this.limits.maxSourceChars) return false;
    this.report("LIMIT_EXCEEDED", "source", `the source would be ${length} characters, the limit is ${this.limits.maxSourceChars}`);
    return true;
  }

  /** New text was taken for the unfinished revision: draw it, now or in the next frame. */
  private textArrived(): void {
    if (this.statusValue === "empty" && this.text.trim() === "") return;
    if (this.gate) {
      this.gate.push(null);
      this.cur!.deferred = true;
    } else this.runPreview();
  }

  setSource(input: { revision: number; source: string; finished?: boolean }): FrameResult {
    if (this.disposed) return this.rejected();
    const call = this.open();
    const { revision, source } = input;
    if (!Number.isSafeInteger(revision) || revision < 0 || typeof source !== "string") {
      this.report("SOURCE_CONFLICT", "source", "setSource needs an integer revision in 0..MAX_SAFE_INTEGER and a string source");
    } else if (this.revision !== null && revision < this.revision) {
      this.report("SOURCE_STALE", "source", `revision ${revision} is older than ${this.revision}`);
    } else if (this.tooLarge(source.length)) {
      // nothing taken
    } else if (this.abandoned && revision === this.revision) {
      this.late(revision);
    } else if (this.revision === null || revision > this.revision) {
      this.startRevision(revision, source);
      if (input.finished) this.finish();
      else this.textArrived();
    } else if (this.finished) {
      // The same finished revision again: the same text is a duplicate (nothing runs, the
      // state the person has reached stays); another text is a conflict, never a restart.
      if (source !== this.text) this.report("SOURCE_CONFLICT", "source", `revision ${revision} is finished with another text: an edit needs a new revision`);
    } else if (!source.startsWith(this.text)) {
      this.report("SOURCE_CONFLICT", "source", `the source does not continue revision ${revision} (${this.text.length} characters received): an edit needs a new revision`);
    } else {
      const grew = source.length > this.text.length;
      this.text = source;
      if (input.finished) this.finish();
      else if (grew) this.textArrived();
    }
    return this.close(call);
  }

  appendSource(input: { revision: number; offset: number; text: string }): FrameResult {
    if (this.disposed) return this.rejected();
    const call = this.open();
    const { revision, offset, text } = input;
    if (!Number.isSafeInteger(revision) || revision < 0 || !Number.isSafeInteger(offset) || offset < 0 || typeof text !== "string") {
      this.report("SOURCE_CONFLICT", "source", "appendSource needs an integer revision in 0..MAX_SAFE_INTEGER, an offset >= 0 and a string text");
    } else if (this.revision !== null && revision < this.revision) {
      this.report("SOURCE_STALE", "source", `revision ${revision} is older than ${this.revision}`);
    } else if (this.revision === null || revision > this.revision) {
      // The first segment of a new revision.
      if (offset !== 0) this.report("SOURCE_GAP", "source", `revision ${revision} starts at offset ${offset}: the text before it is missing`);
      else if (!this.tooLarge(text.length)) {
        this.startRevision(revision, text);
        this.textArrived();
      }
    } else if (this.abandoned) {
      this.late(revision);
    } else if (offset > this.text.length) {
      this.report("SOURCE_GAP", "source", `offset ${offset} is past the ${this.text.length} characters received: ${offset - this.text.length} are missing; nothing was applied`);
    } else {
      const known = this.text.slice(offset, offset + text.length);
      if (text.slice(0, known.length) !== known) {
        this.report("SOURCE_CONFLICT", "source", `the segment at offset ${offset} differs from the text received: an edit needs a new revision`);
      } else if (known.length === text.length) {
        // A duplicate segment: nothing to do.
      } else if (this.finished) {
        this.report("SOURCE_CONFLICT", "source", `revision ${revision} is finished: more text needs a new revision`);
      } else if (!this.tooLarge(offset + text.length)) {
        this.text += text.slice(known.length);
        this.textArrived();
      }
    }
    return this.close(call);
  }

  finishSource(input: { revision: number; digest?: string; length?: number }): FrameResult {
    if (this.disposed) return this.rejected();
    const call = this.open();
    if (this.revision === null || input.revision !== this.revision) {
      this.report("SOURCE_STALE", "source", `revision ${input.revision} is not the current revision ${this.revision ?? "(none)"}`);
    } else if (this.abandoned) {
      // A late completion of a stream that was cancelled or failed finishes nothing.
      this.late(input.revision);
    } else if (!this.finished) {
      this.finish(input);
    } else {
      // A repeated completion of the finished revision (a re-sent event, a second
      // viewer's replay) is idempotent: the terminal state as it is, with whatever the
      // person did since. No program runs, no epoch, no initState, no effect. It must
      // describe the text that was finished; another length or digest is a conflict.
      const digest = this.options.host.digest;
      if (input.length !== undefined && input.length !== this.text.length) {
        this.report("SOURCE_CONFLICT", "source", `revision ${input.revision} was finished with ${this.text.length} characters, this completion says ${input.length}: another source needs a new revision`);
      } else if (input.digest !== undefined && digest && digest(this.text) !== input.digest) {
        this.report("SOURCE_CONFLICT", "source", `revision ${input.revision} was finished with another digest: another source needs a new revision`);
      }
    }
    return this.close(call);
  }

  /** Something of a revision that was abandoned arrived after that: nothing is applied. */
  private late(revision: number): void {
    this.report("SOURCE_ABANDONED", "source", `revision ${revision} was ${this.abandoned === "cancelled" ? "cancelled" : "ended by an error"}: nothing more is taken for it and it is never finished; another source needs a new revision`);
  }

  abandonSource(input: { revision: number; state: "cancelled" | "error"; message?: string }): FrameResult {
    if (this.disposed) return this.rejected();
    const call = this.open();
    if (input.state !== "cancelled" && input.state !== "error") {
      this.report("SOURCE_CONFLICT", "source", "abandonSource needs the state cancelled or error");
    } else if (this.revision === null || input.revision !== this.revision) {
      this.report("SOURCE_STALE", "source", `revision ${input.revision} is not the current revision ${this.revision ?? "(none)"}`);
    } else if (this.finished) {
      this.report("SOURCE_STALE", "source", `revision ${input.revision} is finished: it cannot be cancelled`);
    } else if (!this.abandoned) {
      // Terminal for the revision: the picture (if any) is the last preview, read-only.
      // Nothing waits to be drawn, nothing ticks, nothing leaves.
      this.gate?.cancel();
      this.abandoned = input.state;
      this.statusValue = input.state;
      this.tableIsCurrent = false;
      this.disarm();
      const why = typeof input.message === "string" && input.message !== "" ? `: ${input.message}` : "";
      this.report("SOURCE_ABANDONED", "source", input.state === "cancelled" ? `the source was cancelled before it was complete${why}; what is drawn is an unfinished preview, not the finished interface` : `the source's stream failed before it was complete${why}; what is drawn is an unfinished preview, not the finished interface`);
    }
    return this.close(call);
  }

  /**
   * One update of a source that is still arriving. What its compile, load and render
   * report is marked `incomplete` when it is about the compiler's completion of an
   * unfinished text and not about the program (rulings 7 and 15(9)): a compile error of a
   * prefix, a missing root, the empty tree of a completion, and a runtime error while
   * the text so far is not a complete program as it stands (`const [a, b] = ` is
   * completed with null: "cannot read property 'Symbol.iterator' of null"). A runtime
   * error of a text that IS a complete program is the program's and is not marked; the
   * finish reports whatever is still wrong, unmarked.
   */
  private runPreview(): void {
    const diagnostics = this.cur!.diagnostics;
    const from = diagnostics.length;
    this.previewRan = false;
    try {
      this.runPreviewUpdate();
    } finally {
      // The guest ran this text and no frame came out: what is on screen (if anything)
      // is the picture of an earlier text.
      if (this.previewRan) this.previewStale = this.cur!.frame === null && this.frame !== null;
      for (let i = from; i < diagnostics.length; i++) {
        const d = diagnostics[i]!;
        if (d.phase !== "compile" && d.phase !== "load" && d.phase !== "render") continue;
        if (d.code === "COMPILE_ERROR" || d.code === "NO_ROOT_COMPONENT" || d.code === "EMPTY_TREE" || (d.code === "RUNTIME_ERROR" && !this.sourceIsComplete())) d.incomplete = true;
      }
    }
  }

  /** The update itself (the prototype's runSource, streaming). */
  private runPreviewUpdate(): void {
    this.statusValue = "preview";
    const block = this.guest();
    if (this.cells && !this.stream && !this.wholeTreesOnly) {
      block.setReferences(true);
      this.refs = new TreeRefs();
    }
    const stream = (this.stream ??= {
      compiler: new this.compiler.StreamCompiler(this.incremental, this.cells ? {} : null),
      pending: [], pendingCells: [], started: false, whole: !this.incremental, plain: false, lastCode: null,
    });
    let r;
    try {
      r = stream.compiler.update(this.text);
    } catch (e) {
      this.report("COMPILE_ERROR", "compile", firstLine(e));
      return;
    }
    if (r.reset) {
      stream.pending = [];
      stream.pendingCells = [];
      stream.started = false;
    }
    for (const part of r.appended) stream.pending.push(part);
    for (const cell of r.cells) stream.pendingCells.push(cell);
    // A top-level statement that does something (a call, a loop) must run once per load,
    // from a clean slate: such a program is loaded whole on every update.
    if (!stream.whole && !(r.appended.every((part) => part.declaration) && r.tail.every((part) => part.declaration))) stream.whole = true;
    // Nothing the guest would see has changed (the text was inside a tag that is not
    // complete yet, say): the tree on screen is still the tree of this code. With cells,
    // also while the program has no default export.
    if (this.incremental && (r.code === stream.lastCode || (this.cells && !r.hasDefault))) return;
    stream.lastCode = r.code;
    let json = "";
    this.guestUsed = true;
    this.shownLoad = false;
    this.previewRan = true;
    // What is loaded from here on is the completion's code (statement by statement, or whole).
    this.strict = null;
    try {
      if (!stream.whole) {
        try {
          const appended = stream.pending;
          const cells = stream.pendingCells;
          stream.pending = [];
          stream.pendingCells = [];
          const reset = !stream.started;
          stream.started = true;
          this.loadedWhole = null;
          this.executed = "mixed";
          block.loadParts(reset, appended, r.tail, true, r.staleCells, cells);
        } catch (e) {
          if (!(e instanceof FinishedStatementError)) throw e;
          // A finished statement needs something a later one declares: loaded whole from here on.
          stream.whole = true;
        }
      }
      if (stream.whole) {
        if (this.cells && !stream.plain) {
          // A program that is loaded whole has no finished statements to keep cells for.
          stream.plain = true;
          stream.compiler = new this.compiler.StreamCompiler(true, null);
          r = stream.compiler.update(this.text);
          stream.lastCode = r.code;
        }
        this.loadedWhole = null;
        this.noteWholeLoad(r.code);
        block.load(r.code, true);
        this.loadedWhole = r.code;
      }
      this.programRevision = this.revision!;
    } catch (e) {
      this.fail(e, "load");
      this.settle("render", "");
      return;
    }
    try {
      json = block.render();
    } catch (e) {
      this.fail(e, "render");
    }
    json = this.settle("render", json);
    if (json) this.show(json, "render", true);
  }

  /** A whole load of `code` is about to run in the current instance (also when it then fails). */
  private noteWholeLoad(code: string): void {
    this.executed = this.executed === null || (this.executed !== "mixed" && this.executed.code === code) ? { code } : "mixed";
  }

  /**
   * The complete source: strict compile, then the product.
   *
   * The rule (architect's ruling on finishSource): the strict program runs in a NEW
   * guest instance whenever the surface's instance has executed anything else: a prefix,
   * statements loaded one by one, another text. A person's clicks in the preview do not
   * change that (preview-local state may reset). The instance is kept only when, since
   * it was made, it executed nothing but this same strict output loaded whole, its
   * render is the frame on screen, and the shared state it holds is the session's view
   * (the baseline a new instance would start from); then nothing runs again.
   *
   * The switch is a transaction: the new instance is made (under the next runtime
   * epoch, with the confirmed shared state and pending operations loaded), the program
   * is loaded and its first frame validated FIRST; only then is the old instance
   * disposed. If anything fails (the digest / length check, the strict compile, the
   * load, the render, the frame) the old instance and the old picture stay, the epoch is
   * not advanced, the status is "final-invalid", and the surface is INERT: every event of
   * the tree on screen is STALE_EVENT, no tick reaches the old instance, a receipt
   * updates the session's state but draws nothing. A new source revision ends that.
   */
  private finish(check: { digest?: string; length?: number } = {}): void {
    this.gate?.cancel();
    this.finished = true;
    this.previewStale = false;
    const invalid = (code?: SessionDiagnostic["code"], phase?: SessionDiagnosticPhase, message?: string, line?: number) => {
      this.statusValue = "final-invalid";
      this.finalInvalid = true;
      this.tableIsCurrent = false;
      this.disarm();
      if (code && phase && message !== undefined) this.report(code, phase, message, line);
    };
    if (check.length !== undefined && check.length !== this.text.length) {
      return invalid("SOURCE_DIGEST_MISMATCH", "source", `the finished source should have ${check.length} characters, ${this.text.length} were received`);
    }
    if (check.digest !== undefined) {
      const digest = this.options.host.digest;
      if (!digest) this.report("SOURCE_DIGEST_UNCHECKED", "source", "finishSource got a digest and the host has no digest function: not checked");
      else if (digest(this.text) !== check.digest) return invalid("SOURCE_DIGEST_MISMATCH", "source", "the digest of the source received is not the one given");
    }
    let code: string;
    try {
      code = this.compiler.compileStrict(this.text);
    } catch (e) {
      const message = firstLine(e);
      const at = /\((\d+):\d+\)\s*$/.exec(message);
      return invalid("COMPILE_ERROR", "compile", message, at ? Number(at[1]) : undefined);
    }
    const reuse =
      !this.touched && this.executed !== null && this.executed !== "mixed" && this.executed.code === code && this.loadedWhole === code &&
      this.shownLoad && this.tableIsCurrent && this.frame !== null && this.refs === null &&
      JSON.stringify(this.guestView) === JSON.stringify(this.shared.view());
    if (reuse) {
      this.stream = null;
      this.programRevision = this.revision!;
      this.frame!.envelope.sourceRevision = this.programRevision;
    } else if (this.executed === null) {
      // The instance has run nothing: the program is its first.
      this.stream = null;
      this.refs = null;
      this.programRevision = this.revision!;
      if (!this.loadAndRenderFinal(code)) return invalid();
    } else {
      // The transaction. Everything that belongs to the instance is put aside, the
      // candidate takes its place for the load and the render, and one of the two goes.
      const old = {
        block: this.block, epoch: this.runtimeEpoch, lastGuestFrame: this.lastGuestFrame, guestView: this.guestView, sched: this.sched, executed: this.executed,
        loadedWhole: this.loadedWhole, shownLoad: this.shownLoad, refs: this.refs, stream: this.stream, programRevision: this.programRevision, bindings: this.bindings,
      };
      this.disarm();
      this.refs = null;
      this.stream = null;
      this.executed = null;
      this.loadedWhole = null;
      this.sched = { r: false, n: null };
      let candidate: SandboxBlock | null = null;
      let ok = false;
      try {
        candidate = this.block = this.createGuest();
        this.programRevision = this.revision!;
        ok = this.loadAndRenderFinal(code);
      } catch (e) {
        // No room for a second instance in the page's budget: said so, and the switch
        // does not happen (the budget is never exceeded to run two).
        if (e instanceof BudgetError) this.report("LIMIT_EXCEEDED", "engine", `the finished program needs a new guest instance and the page's budget has no room for it: ${firstLine(e)}`);
        else this.fail(e, "engine");
      }
      if (!ok) {
        try {
          candidate?.dispose();
        } catch {
          // The candidate is gone either way.
        }
        this.block = old.block;
        this.runtimeEpoch = old.epoch;
        this.lastGuestFrame = old.lastGuestFrame;
        this.guestView = old.guestView;
        this.sched = old.sched;
        this.executed = old.executed;
        this.loadedWhole = old.loadedWhole;
        this.shownLoad = old.shownLoad;
        this.refs = old.refs;
        this.stream = old.stream;
        this.programRevision = old.programRevision;
        this.bindings = old.bindings;
        return invalid();
      }
      old.block.dispose();
    }
    this.statusValue = "ready";
    this.effectsOpen = true;
    this.offerInitialState();
  }

  /** Load the strict program into the current instance and render it. */
  private loadAndRenderFinal(code: string): boolean {
    const block = this.guest();
    this.guestUsed = true;
    this.shownLoad = false;
    let json = "";
    try {
      this.loadedWhole = null;
      this.noteWholeLoad(code);
      this.strict = { block, source: this.text };
      block.load(code, false);
      this.loadedWhole = code;
      try {
        json = block.render();
      } catch (e) {
        this.fail(e, "render");
      }
    } catch (e) {
      this.fail(e, "load");
    }
    json = this.settle("render", json);
    return json !== "" && this.show(json, "render");
  }

  /** Once per revision, when no saved state exists: the defaults of the program's keys. */
  private offerInitialState(): void {
    if (this.initSent || this.shared.revision !== 0 || this.shared.pending.length) return;
    this.initSent = true;
    let defaults: Record<string, JsonValue>;
    try {
      defaults = JSON.parse(this.guest().sharedDefaults()) as Record<string, JsonValue>;
    } catch {
      return;
    }
    if (Object.keys(defaults).length === 0) return;
    if (this.options.adapters?.state === false) {
      // Said once per finished source: the program's shared values are its defaults, here only.
      this.report("UNSUPPORTED_CAPABILITY", "state", `useSharedState (${Object.keys(defaults).join(", ").slice(0, 120)}) is not saved or shared: this surface has no host adapter for shared state`);
      return;
    }
    // An initialisation is a request like a write: it needs an id that cannot repeat.
    const operationId = this.newId("operation");
    if (operationId === null) {
      this.report("UNSUPPORTED_CAPABILITY", "state", "the shared state's defaults were not proposed: the host gave no unique operation id");
      return;
    }
    this.cur!.effects.push({ type: "initState", ...this.effectBase(), operationId, expectedRevision: 0, defaults, schemaVersion: this.options.stateSchemaVersion ?? 1 });
  }

  // ---- events ------------------------------------------------------------------------------

  dispatch(input: DispatchInput): FrameResult {
    const validity = {
      disposed: this.disposed,
      surfaceId: this.options.surfaceId,
      surfaceGeneration: this.options.surfaceGeneration,
      runtimeEpoch: this.runtimeEpoch,
      frame: this.frame?.envelope ?? null,
      tableIsCurrent: this.tableIsCurrent,
      inert: this.finalInvalid || this.abandoned !== null,
      bindings: this.bindings,
      event: input,
    };
    if (this.disposed) {
      const result = this.rejected();
      result.diagnostics.push({ code: "STALE_EVENT", phase: "event", message: staleEventReason(validity)! });
      return result;
    }
    const call = this.open();
    if (this.frame && !this.bindings) validity.bindings = this.bindings = collectBindings(this.frame.tree);
    const stale = staleEventReason(validity);
    if (stale !== null) {
      this.report("STALE_EVENT", "event", stale);
      return this.close(call);
    }
    // The arguments, against the event's own schema: all of them or none (ruling 10).
    const node = findNode(this.frame!.tree, input.nodeId)!;
    // The text limit is the one of the component's controlled value (ruling 4: one number for both directions).
    const checked = checkHandlerArguments(eventArgumentsKind(this.options.catalog, node.g, node.t, input.name), input.args ?? [], eventTextLimit(this.options.catalog, node.g, node.t));
    if (!checked.ok) {
      const diagnostic: SessionDiagnostic = { code: "INVALID_EVENT", phase: "event", message: `${input.name} of <${node.t}> was not delivered: ${checked.reason}`.slice(0, MAX_DIAGNOSTIC_MESSAGE_CHARS), nodeId: node.i };
      call.diagnostics.push(diagnostic);
      return this.close(call);
    }
    let json = "";
    this.touched = true;
    try {
      json = this.guest().dispatch(input.handler, JSON.stringify(checked.args));
    } catch (e) {
      this.fail(e, "event");
    }
    json = this.settle("event", json);
    if (json) this.show(json, "event");
    return this.close(call);
  }

  // ---- state -----------------------------------------------------------------------------------

  private rerenderFromState(): void {
    // A failed finish: the instance on screen is not the product; the state is kept, nothing is drawn.
    if (this.finalInvalid || this.abandoned) return;
    const put = this.putShared();
    if (put === null && this.frame) this.notShown();
    const json = this.settle("render", put ?? "");
    if (json) this.show(json, "state");
    else if (this.frame) {
      // The tree did not change, the revision it stands on may have.
      this.frame.envelope.stateRevision = this.shared.revision;
    }
  }

  /** A receipt that names a surface must name this one (ruling 5: ids are checked inside scope + surface + generation). */
  private foreign(receipt: ReceiptIdentity, phase: SessionDiagnosticPhase): boolean {
    const other =
      (receipt.surfaceId !== undefined && receipt.surfaceId !== this.options.surfaceId) ||
      (receipt.surfaceGeneration !== undefined && receipt.surfaceGeneration !== this.options.surfaceGeneration);
    if (other) this.report("STALE_RECEIPT", phase, `the receipt is for surface ${String(receipt.surfaceId ?? this.options.surfaceId).slice(0, 60)} generation ${String(receipt.surfaceGeneration)}, not this one`);
    return other;
  }

  /**
   * Operations lose their overlay: reported, handed back, never sent again. `reason` is
   * the caller's: the decision that is being made here, as data. The diagnostic (`code`,
   * `why`) is words for a person and a log; nothing reads the reason out of it.
   */
  private drop(operations: PendingOperation[], reason: SessionDropReason, code: "STATE_CONFLICT" | "STATE_DENIED", why: string): void {
    this.handBack(operations, reason, code, why);
  }

  /** The list is written here and nowhere else. `reason`: the session's own (drop(),
   *  one of SESSION_DROP_REASONS), or a host's from a `withdrawn` receipt, validated (droppedReasonOf). */
  private handBack(operations: PendingOperation[], reason: DroppedReason, code: "STATE_CONFLICT" | "STATE_DENIED", why: string): void {
    if (operations.length === 0) return;
    for (const p of operations) this.cur!.dropped.push({ operationId: p.operationId, operations: p.operations, reason });
    this.report(code, "state", `${why}; taken back, not sent again: ${operations.map((p) => p.operationId).join(", ")}`);
  }

  /**
   * The host withdrew a local edit before it left the host (StateReceipt "withdrawn").
   * Not an answer of the server: no denial, no conflict of a request. The named
   * operation and the edits after it lose their overlay with the receipt's reason; an
   * operation that is out AHEAD of it stays out and is answered by its own receipt.
   */
  private withdrawnByHost(receipt: Extract<StateReceipt, { type: "withdrawn" }>): void {
    const shared = this.shared;
    const id = receipt.operationId;
    const at = shared.pending.findIndex((p) => p.operationId === id);
    const out = shared.out;
    if (at < 0) {
      if (out && out.operationId === id && out.withdrawn) {
        // Its overlay went earlier (and was handed back then); the host now says it never
        // left: nothing is waited for any more. Nothing to hand back a second time.
        shared.out = null;
      } else if (!shared.fenced.delete(id)) {
        // Not waiting: settled before, withdrawn before (a repeated receipt), or never this surface's.
        this.report("STALE_RECEIPT", "state", `operation ${String(id).slice(0, 80)} is not waiting`);
        return;
      }
    } else {
      // The named one is the request that is out: the host says it was never sent on, so
      // no answer will come for it.
      if (out && out.operationId === id) shared.out = null;
      // The receipt's reason as data: one of DROP_REASONS, or (a newer host) its own word
      // passed on as it is; what is not a short string is "unspecified". Never a guess.
      const reason = droppedReasonOf(receipt.reason);
      const gone = shared.pending.splice(at);
      this.handBack(gone, reason, "STATE_CONFLICT", `the host withdrew ${String(id).slice(0, 80)} before it was sent (${reason})${gone.length > 1 ? ` and the ${gone.length - 1} later change${gone.length === 2 ? "" : "s"} made on it` : ""}`);
      const draft = draftOf(receipt.draftOperations);
      const entry = this.cur!.dropped.find((d) => d.operationId === id);
      if (draft && entry) entry.draftOperations = draft;
    }
    // The confirmed state the host holds: newer is a confirmed state from elsewhere (what
    // is still unconfirmed here was computed on older data); equal or older moves nothing.
    if (receipt.revision > shared.revision) {
      this.concurrent(receipt.revision, receipt.state);
      this.sendNext();
    } else {
      this.sendNext();
      this.rerenderFromState();
    }
  }

  /**
   * A newer confirmed state that is not the proven continuation of this surface's own
   * chain (someone else's write, or a late receipt): it is shown as it is. Operations
   * computed on older data are NOT put on top of it (ruling 6).
   */
  private concurrent(revision: number, state: SharedObject): void {
    if (!this.shared.advance(revision, state)) return;
    this.drop(this.shared.withdrawAll(), "concurrent-state", "STATE_CONFLICT", `the state changed to revision ${revision} from elsewhere: operations computed on older data are not re-applied`);
    // The revision fence (ruling 5), only with the host's declared guarantee: this
    // confirmed revision is above what the unanswered request expected, so that request
    // can add no write after it. It stops blocking; new interactions start from here.
    if (this.options.stateGuarantees?.revisionFence === true) this.shared.fence(revision);
    this.rerenderFromState();
  }

  uncertainOperation() {
    const out = this.shared.out;
    return out?.uncertain ? { operationId: out.operationId, baseRevision: out.baseRevision, operations: out.operations.map((o) => ({ ...o })), attempts: out.attempts, withdrawn: out.withdrawn } : null;
  }

  retryState(): FrameResult {
    if (this.disposed) return this.rejected();
    const call = this.open();
    const out = this.shared.out;
    if (out?.uncertain) {
      // The same request: its id, its expected revision, its body. Nothing is recomputed.
      out.uncertain = false;
      out.attempts++;
      // Also not the envelope: after a source switch the retry still says the source
      // revision of the program that made the write.
      call.effects.push(this.proposal(out));
    }
    return this.close(call);
  }

  applyState(receipt: StateReceipt): FrameResult {
    if (this.disposed) return this.rejected();
    const call = this.open();
    const shared = this.shared;
    if (this.foreign(receipt, "state")) return this.close(call);
    if (receipt.type === "uncertain") {
      const waiting = shared.out;
      if (!waiting || waiting.operationId !== receipt.operationId) {
        // Not the request that is out (answered meanwhile, or released by the fence): nothing to hold.
        if (!shared.fenced.has(receipt.operationId)) this.report("STALE_RECEIPT", "state", `operation ${String(receipt.operationId).slice(0, 80)} is not waiting`);
        return this.close(call);
      }
      waiting.uncertain = true;
      const why = typeof receipt.reason === "string" && receipt.reason !== "" ? ` (${receipt.reason.slice(0, 80)})` : "";
      const behind = shared.pending.length - (waiting.withdrawn ? 0 : 1);
      this.report("STATE_UNCERTAIN", "state", `no answer for ${waiting.operationId}${why}, attempt ${waiting.attempts}: it is not known whether it was saved. Nothing is shown as saved and nothing else is sent${behind > 0 ? ` (${behind} later change${behind === 1 ? "" : "s"} wait)` : ""}; retry sends the same request again`);
      return this.close(call);
    }
    if (receipt.type !== "denied" && !(Number.isSafeInteger(receipt.revision) && receipt.revision >= 0 && receipt.state !== null && typeof receipt.state === "object" && !Array.isArray(receipt.state))) {
      this.report("STALE_RECEIPT", "state", "a receipt needs a revision that is an integer in 0..MAX_SAFE_INTEGER and a state object");
      return this.close(call);
    }
    if (receipt.type === "snapshot") {
      // Older: refused. The same revision again: nothing. Neither moves the state back.
      if (receipt.revision < shared.revision) this.report("STALE_RECEIPT", "state", `state revision ${receipt.revision} is older than ${shared.revision}`);
      else this.concurrent(receipt.revision, receipt.state);
      return this.close(call);
    }
    if (receipt.type === "withdrawn") {
      this.withdrawnByHost(receipt);
      return this.close(call);
    }
    const out = shared.out;
    if (!out || out.operationId !== receipt.operationId) {
      if (shared.fenced.delete(receipt.operationId)) {
        // The late receipt of a request the fence released: reconciled only. Whatever it
        // says, it brings no overlay back and moves nothing backwards; a state that is
        // really newer is taken like any confirmed state from elsewhere.
        if (receipt.type !== "denied") this.concurrent(receipt.revision, receipt.state);
        return this.close(call);
      }
      this.report("STALE_RECEIPT", "state", `operation ${String(receipt.operationId).slice(0, 80)} is not waiting`);
      return this.close(call);
    }
    shared.out = null;
    if (out.withdrawn) {
      // The late receipt of a request whose overlay is gone: it only moves the confirmed
      // state forward by revision (and what was queued since on older data goes with
      // that). It never brings the old overlay back.
      if (receipt.type !== "denied") this.concurrent(receipt.revision, receipt.state);
      this.sendNext();
      return this.close(call);
    }
    const head = shared.pending.shift()!;
    if (receipt.type === "accepted") {
      // The chain continues only if what was confirmed is exactly the state the later
      // operations were computed on: the confirmed state plus this operation.
      const proven = receipt.revision > shared.revision && sameJson(receipt.state, applyOperations(shared.confirmed, head.operations));
      shared.advance(receipt.revision, receipt.state);
      if (!proven) this.drop(shared.pending.splice(0), "concurrent-state", "STATE_CONFLICT", `${head.operationId} was accepted as revision ${receipt.revision} with a state that is not this surface's own next state`);
    } else if (receipt.type === "conflict") {
      shared.advance(receipt.revision, receipt.state);
      this.drop([head, ...shared.pending.splice(0)], "conflict", "STATE_CONFLICT", `the state changed to revision ${receipt.revision} before ${head.operationId}`);
    } else {
      this.drop([head, ...shared.pending.splice(0)], "denied", "STATE_DENIED", String(receipt.code).slice(0, 80));
    }
    this.sendNext();
    this.rerenderFromState();
    return this.close(call);
  }

  applyResult(receipt: ResultReceipt): FrameResult {
    if (this.disposed) return this.rejected();
    const call = this.open();
    if (this.foreign(receipt, "action")) return this.close(call);
    if (!this.pendingRequests.delete(receipt.requestId)) {
      this.report("STALE_RECEIPT", "action", `request ${String(receipt.requestId).slice(0, 80)} is not waiting`);
    } else if (receipt.state && typeof receipt.state === "object" && !Array.isArray(receipt.state) && Number.isSafeInteger(receipt.committedStateRevision)) {
      // The state an action committed is a confirmed state from elsewhere, like a snapshot.
      this.concurrent(receipt.committedStateRevision!, receipt.state);
    }
    return this.close(call);
  }

  pendingOperations() {
    return this.shared.pending.map((p) => ({ ...p }));
  }

  // ---- time ----------------------------------------------------------------------------------

  private get frozen(): boolean {
    return !(this.visibility.visible && this.visibility.foreground);
  }

  /** The guest's clock: the host's, standing still while the surface is frozen. */
  private guestNow(): number {
    return (this.frozenAt ?? this.options.host.now()) - this.clockOffset;
  }

  private readSchedule(): void {
    try {
      const next = JSON.parse(this.block.schedule()) as { r?: unknown; n?: unknown };
      this.sched = { r: next.r === true, n: typeof next.n === "number" ? next.n : null };
    } catch {
      this.sched = { r: false, n: null };
    }
    this.arm();
  }

  private disarm(): void {
    const scheduler = this.options.host.scheduler;
    if (!scheduler) return;
    if (this.armedFrame !== null) scheduler.cancelFrame(this.armedFrame);
    if (this.armedTimer !== null) scheduler.clearTimer(this.armedTimer);
    this.armedFrame = null;
    this.armedTimer = null;
  }

  /** With a host scheduler: (re)arm it for the guest's schedule. Nothing is armed while
   *  nothing is pending, or while the surface is frozen (setVisibility arms again). */
  private arm(): void {
    const scheduler = this.options.host.scheduler;
    if (!scheduler) return;
    this.disarm();
    if (this.disposed || this.finalInvalid || this.abandoned || this.frozen || (!this.sched.r && this.sched.n === null)) return;
    const now = this.options.host.now();
    const wait = this.budget.pausedFor(now);
    const run = () => {
      this.armedFrame = null;
      this.armedTimer = null;
      if (this.disposed) return;
      const result = this.tick();
      this.options.host.onFrame?.(result);
    };
    if (wait > 0) this.armedTimer = scheduler.setTimer(() => {
      this.armedTimer = null;
      this.arm();
    }, wait);
    else if (this.sched.r) this.armedFrame = scheduler.requestFrame(run);
    else this.armedTimer = scheduler.setTimer(run, Math.max(0, this.sched.n! + this.clockOffset - now));
  }

  schedule(): SurfaceSchedule {
    const now = this.options.host.now();
    const wait = this.disposed ? 0 : this.budget.pausedFor(now);
    return { frame: this.sched.r, nextAt: this.sched.n === null ? null : this.sched.n + this.clockOffset, pausedUntil: wait > 0 ? now + wait : 0, frozen: this.frozen };
  }

  tick(nowMs?: number): FrameResult {
    if (this.disposed) return this.rejected();
    const call = this.open();
    const host = this.options.host;
    const now = nowMs ?? host.now();
    // A failed finish: the instance on screen gets no tick. (A picture that is inert
    // because a frame was rejected still ticks: a later valid frame is how it recovers.)
    if (this.finalInvalid || this.abandoned) return this.close(call);
    if (this.frozen) {
      this.report("NOT_VISIBLE", "timer", "the surface is not visible: timers do not run");
      return this.close(call);
    }
    const wait = this.budget.pausedFor(now);
    if (wait > 0) {
      if (!this.pausedReported) this.report("TIMERS_PAUSED", "timer", `timers are over their time budget: paused for ${Math.ceil(wait)} ms`);
      this.pausedReported = true;
      return this.close(call);
    }
    this.pausedReported = false;
    const t0 = host.now();
    this.touched = true;
    let result: { t: unknown; r?: unknown; n?: unknown } | null = null;
    let interrupted = false;
    try {
      const text = this.block.tick(now - this.clockOffset);
      // The tick's answer holds the frame: the same quota, before it is parsed.
      const parsed = parseFrameText(text, this.limits.maxFrameBytes + 256);
      if (parsed.diagnostic) this.cur!.diagnostics.push(parsed.diagnostic);
      else result = parsed.raw as { t: unknown };
    } catch (e) {
      interrupted = this.fail(e, "timer");
    }
    const t1 = host.now();
    this.budget.record(t1, t1 - t0, interrupted);
    const again = this.settle("timer", "");
    const frameText = again || (result?.t ? JSON.stringify(result.t) : "");
    if (frameText) this.show(frameText, "timer");
    if (result && !again) {
      // The schedule after the tick came with it.
      this.sched = { r: result.r === true, n: typeof result.n === "number" ? result.n : null };
      this.arm();
    } else call.guest = true;
    return this.close(call);
  }

  setVisibility(visibility: Partial<Visibility>): FrameResult {
    if (this.disposed) return this.rejected();
    const call = this.open();
    const was = this.frozen;
    const reduced = this.visibility.reducedMotion;
    this.visibility = { ...this.visibility, ...visibility };
    const now = this.options.host.now();
    if (this.visibility.reducedMotion !== reduced) this.motionChanged();
    if (!was && this.frozen) {
      this.frozenAt = now;
      this.disarm();
    } else if (was && !this.frozen) {
      // Back (ruling 7): the guest's clock goes on from the point where it stopped. No
      // catch-up by default (maxCatchUpMs 0); a host may choose up to 1000 ms. Either way
      // an interval that is overdue runs once, not once per missed period.
      const away = now - (this.frozenAt ?? now);
      this.clockOffset += Math.max(0, away - this.limits.maxCatchUpMs);
      this.frozenAt = null;
      this.arm();
    }
    return this.close(call);
  }

  /**
   * The trusted motion policy changed (the reducedMotion ruling): the guest is told at
   * once. Its frame callbacks pause (or go on, without replaying what was missed), and a
   * program that reads useReducedMotion() draws its static pose in the frame this
   * returns. Shared state is untouched: it is a render, not an event (nothing leaves).
   */
  private motionChanged(): void {
    if (this.finalInvalid || this.abandoned) return;
    const call = this.cur!;
    call.guest = true;
    let json = "";
    try {
      json = this.guest().setMotion(this.visibility.reducedMotion);
    } catch (e) {
      this.fail(e, "render");
      if (this.frame) this.notShown();
    }
    json = this.settle("render", json);
    if (json) this.show(json, "render", this.statusValue === "preview");
  }

  // ---- the rest -------------------------------------------------------------------------------

  current(): SurfaceFrame | null {
    return this.frame;
  }

  repeatedDiagnostics(): RepeatedDiagnostics {
    const none: RepeatedDiagnostics = { available: false, entries: [], suppressed: 0 };
    if (this.disposed) return none;
    let raw: unknown;
    try {
      // An injected runtime may have no such method; a guest script without the extension answers null.
      const text = typeof this.block.reports === "function" ? this.block.reports() : null;
      if (text === null) return none;
      raw = JSON.parse(text);
    } catch {
      // The guest is gone, or what it answered is not the table.
      return none;
    }
    if (!raw || typeof raw !== "object" || !Array.isArray((raw as { e?: unknown }).e)) return none;
    const table = raw as { e?: unknown; s?: unknown } | null;
    const entries: RepeatedDiagnostics["entries"] = [];
    for (const item of Array.isArray(table?.e) ? (table.e as { l?: unknown; m?: unknown; n?: unknown }[]) : []) {
      if (!item || typeof item.l !== "string" || typeof item.m !== "string" || typeof item.n !== "number") continue;
      const kind = guestLogDiagnostic(item.l, item.m);
      if (kind) entries.push({ code: kind, phase: "timer", message: item.m.slice(0, MAX_DIAGNOSTIC_MESSAGE_CHARS), count: item.n });
    }
    return { available: true, entries, suppressed: typeof table?.s === "number" ? table.s : 0 };
  }

  status(): SurfaceStatus {
    return this.statusValue;
  }

  inert(): boolean {
    return this.inertReason() !== null;
  }

  inertReason(): InertReason | null {
    if (this.disposed) return "disposed";
    if (this.finalInvalid) return "final-invalid";
    if (this.abandoned) return this.abandoned === "cancelled" ? "source-cancelled" : "source-error";
    // A picture whose handlers are gone: it stays, and it is not interactive.
    if (this.frame !== null && !this.tableIsCurrent) return this.staleWhy;
    return null;
  }

  capabilities(): Record<string, boolean> {
    const asked = this.options.capabilities ?? {};
    const out: Record<string, boolean> = {};
    const adapters = this.options.adapters ?? {};
    const adapted: Record<string, boolean | undefined> = { sharedState: adapters.state, reply: adapters.action, openLink: adapters.navigation };
    for (const name of Object.keys(SUPPORTED_CAPABILITIES)) out[name] = SUPPORTED_CAPABILITIES[name]! && asked[name] !== false && adapted[name] !== false;
    for (const name of Object.keys(asked)) if (!Object.hasOwn(out, name)) out[name] = false;
    return out;
  }

  memory(): { used: number; limit: number } {
    return this.disposed ? { used: 0, limit: 0 } : this.block.memory();
  }

  dispose(): void {
    if (this.disposed) return;
    // The guest goes, and every timer in it; nothing of the host's may fire after.
    this.disarm();
    this.gate?.cancel();
    this.disposed = true;
    this.statusValue = "disposed";
    this.shared.pending.length = 0;
    this.shared.out = null;
    this.pendingRequests.clear();
    this.bindings = null;
    this.block.dispose();
  }
}
