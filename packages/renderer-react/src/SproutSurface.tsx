/**
 * <SproutSurface>: one session Surface, drawn in the host's React tree.
 *
 * The component owns a Surface from mount to unmount (it is made in a layout effect and
 * disposed in its cleanup; a change of engine, surface id, catalog, profile, limits or
 * compiler options makes a new one). Source comes in one of two ways: `source`, the
 * whole text at once, or `stream`, a handle the host pushes chunks into.
 *
 * Source revisions are the HOST's. A whole source comes with `sourceRevision`, a stream
 * binds one per run (sourceStream.ts): the number goes into the session unchanged, and
 * the frames, effects and results that come out carry it. Nothing here counts for the
 * host: a surface mounted on a message that is at revision 7 is at revision 7.
 *   - same revision, same text (a second viewer, a reconnect, a remount): a replay; the
 *     session runs no new program;
 *   - same revision, another text: refused (SOURCE_CONFLICT), the picture stays;
 *   - a new revision, also with the same bytes: a new program at that revision;
 *   - an older revision than the surface holds: refused (SOURCE_STALE).
 * WITHOUT a revision the surface is a PREVIEW of a source that has not been published:
 * it is drawn and can be tried, and it sends nothing (the session is made without the
 * state, action and navigation adapters, so a write stays in the block and a reply or a
 * link is not delivered). When the source gets its revision the surface makes a NEW
 * session surface for it: the formal program is bound to that revision from its first
 * frame, no frame of the preview is relabelled, and what a person changed in the
 * preview is not carried over. `sourceRevision="local"` is the explicit third way: the
 * surface numbers revisions itself (1, 2, ...) and sends effects under those numbers,
 * for a host that has no source authority to disagree with.
 * A session surface belongs to one of these three (authority / local / preview): going
 * from one to another makes a new one, so the numbers of one never meet the others'.
 *
 * Synchronous commit. Every session call returns its frame, and the frame is on screen
 * before the call that caused it returns to the browser:
 *   - `source` (and what a stream already holds at mount) is fed from a layout effect:
 *     React flushes a state update made there synchronously, before paint. No flushSync
 *     (React refuses it inside a lifecycle);
 *   - a pushed chunk, finishSource, a DOM event's dispatch, a timer tick, a state receipt
 *     and a deferred (coalesced) frame arrive from outside React's render: their frame
 *     is committed inside flushSync. For dispatch this is what lets a controlled field
 *     see the value its handler set before the DOM event returns (the caret stays).
 * A host must therefore push chunks from a transport callback, a timer or an event
 * handler, not from a render or an effect.
 *
 * Events go the other way: DOM event -> bounded `$event` fields -> surface.dispatch with
 * the node's binding and the committed frame's revision. A refused event (STALE_EVENT)
 * changes nothing on screen and is reported through onDiagnostics.
 */
import { Component, useCallback, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ReactNode, SyntheticEvent } from "react";
// The reason is in the header: frames that arrive outside React's render are committed at once.
import { flushSync } from "react-dom";
import { PRIMITIVES_VERSION } from "@genui/protocol";
import type { Catalog, Diagnostic, JsonValue, PrimitivesVersion, Profile, ResourceKind } from "@genui/protocol";
import { coalescePerFrame } from "@genui/session";
import type { CompilerFeatures, Effect, FrameResult, InertReason, Prepared, ResultReceipt, StateReceipt, Surface, SurfaceFrame, SurfaceLimits, SurfaceStatus } from "@genui/session";
import { isSafeUrl } from "@genui/validator";
import type { ResourcePolicy } from "@genui/validator";
import { SproutFrame } from "./SproutFrame";
import type { SproutFrameProps } from "./SproutFrame";
import { SurfaceContext } from "./context";
import type { SproutLinkProps, SproutSurfaceContext } from "./context";
import { defaultEnvironment } from "./environment";
import type { SproutEnvironment } from "./environment";
import { REDUCED_MOTION_CSS, renderTree } from "./renderTree";
import type { Dispatch, NoticeInfo, RenderContext, RendererMap } from "./renderTree";
import { createTickScheduler } from "./scheduler";
import type { TickScheduler } from "./scheduler";
import type { SourceBinding, SourceStream } from "./sourceStream";

export type ProposeStateEffect = Extract<Effect, { type: "proposeState" }>;
export type InitStateEffect = Extract<Effect, { type: "initState" }>;
export type EmitActionEffect = Extract<Effect, { type: "emitAction" }>;

/** The host's side of what a block may ask for. Each is optional; see the defaults. */
/**
 * What the host does for a surface. EVERY function is optional and NOTHING is made up
 * when one is missing (ruling 15(8)): without `proposeState` the block's shared state
 * is unavailable, without `emitAction` its actions, without `openLink` its links. The
 * program's request then gets UNSUPPORTED_CAPABILITY (shown in the block's status line
 * when it stopped a save or an action) and nothing is accepted locally. Local state
 * (useState) works without any adapter. For a demo on one machine there is
 * `createEphemeralState()`: an explicit adapter that keeps the state in this window, and
 * the surface labels the block as such.
 */
export interface SproutHostAdapters {
  /** true: `proposeState` keeps the state in this window only (createEphemeralState). The
   *  surface then says so on the block ("Only in this window: not saved or shared"); a
   *  host cannot switch that label off, only word it (renderEphemeralNote). */
  ephemeral?: boolean;
  /**
   * Without it shared state is UNSUPPORTED_CAPABILITY (not a state of this mount).
   * Shared state, out: a setter ran (proposeState) or the finished program offers its
   * defaults for a create-if-absent (initState). Answer through `reply`, now or later:
   * accepted / conflict / denied for a proposal, a snapshot for an init.
   * Default: an in-memory state of this mount only (every proposal is accepted).
   */
  proposeState?(effect: ProposeStateEffect | InitStateEffect, reply: (receipt: StateReceipt) => void): void;
  /** Shared state, in: confirmed state someone else saved. Returns how to unsubscribe. */
  subscribeState?(surfaceId: string, listener: (receipt: StateReceipt) => void): () => void;
  /** An action of the block (raft.reply -> action "reply"). Without it the action is
   *  UNSUPPORTED_CAPABILITY and is not emitted. */
  emitAction?(effect: EmitActionEffect, reply: (receipt: ResultReceipt) => void): void;
  /**
   * A link was activated: an <a> of the tree was clicked ("link"), or a handler called
   * raft.openLink ("guest"). Only http(s) URLs arrive. Nothing has navigated and nothing
   * will: the host shows the real target and opens it, or does not. Without it a link
   * does nothing and says so (UNSUPPORTED_CAPABILITY).
   */
  openLink?(url: string, info: { surfaceId: string; from: "link" | "guest" }): void;
  /**
   * Remote resources are DENIED BY DEFAULT. A URL the page would fetch (img src / srcSet,
   * an SVG image, a video poster, a media source) reaches the DOM only when this returns
   * a URL for it, and the returned URL is the one in the DOM: the host's own proxy, or
   * the same URL when the host allows it. Return null to refuse: the image is replaced
   * by its alt text and the block reports RESOURCE_BLOCKED. Synchronous. CSS url(),
   * @import and @font-face are never loaded, whatever this says. Default: none (every
   * remote resource is blocked). It is read when a frame is validated: a change of
   * policy shows with the block's next frame.
   */
  resolveResource?(url: string, kind: ResourceKind, info: { surfaceId: string }): string | null | undefined;
  /** What a URL the resolver returns may be (default: https without credentials, or a
   *  bounded inline PNG / JPEG / WebP), and the trusted base for the guest's relative
   *  paths. Read when the surface is made. See @genui/validator, ResourcePolicy. */
  resourcePolicy?: ResourcePolicy;
  /** web-open/1: guest class name -> host class the host PUBLISHES for guests. Every other
   *  guest class is namespaced to the surface and cannot touch the host's CSS. Read when
   *  the surface is made. */
  publicClasses?: Readonly<Record<string, string>>;
}

export type SproutCallKind = "source" | "append" | "finish" | "abandon" | "motion" | "dispatch" | "tick" | "state" | "result" | "deferred";

/** Whose numbers a surface's source revisions are (the header of this file). */
export type SproutRevisionSpace = "authority" | "local" | "preview";

/**
 * With every result: the revision of the program the surface holds after it, in the
 * host's terms. `sourceRevision` is the host's number when the surface is bound to one
 * ("authority"), and null otherwise: the envelope of a "local" or "preview" frame has a
 * number too (the surface's own count), which is NOT a revision of the host's and must
 * not be sent to it as one. Effects carry their own `sourceRevision` (the program that
 * asked); a "preview" surface emits none.
 */
export interface SproutResultInfo {
  revisionSpace: SproutRevisionSpace;
  sourceRevision: number | null;
}

export interface SproutTiming {
  kind: SproutCallKind;
  /** Wall time of the session call (compile, guest, validation), on environment.now(). Not the commit, not the paint. */
  sessionMs: number;
  /** Wall time of the React commit that followed, 0 when no frame came out. */
  commitMs: number;
  changed: boolean;
}

export interface SproutSurfaceProps {
  /** `await prepare()` of @genui/session, made once by the host. */
  engine: Prepared;
  surfaceId: string;
  surfaceGeneration?: number;
  /** The catalog (data) the tree is validated against. Keep the object stable: a new one is a new surface. */
  catalog: Catalog;
  /** Catalog component name -> implementation. */
  components: RendererMap;
  /** Default "portable/1". Fixed for the surface's life. */
  profile?: Profile;
  /** "portable/1" only: the primitives version (default "portable-primitives/1"; this
   *  renderer draws /1 and /2: RENDERER_PRIMITIVES_VERSIONS). Fixed for the surface's life. */
  primitivesVersion?: PrimitivesVersion;
  /** The whole source, at once. */
  source?: string;
  /**
   * Which revision `source` is (with `stream`, each run has its own: sourceStream.ts).
   *  - a number: the host's revision of this source, passed UNCHANGED to the session.
   *    Keep it with the source: the same number with another text is refused
   *    (SOURCE_CONFLICT), a new number is a new program even for the same text, the
   *    same number and text again is a replay;
   *  - absent: a preview without an authoritative revision. Drawn, can be tried, sends
   *    nothing (no shared-state proposal, no action, no link), whatever adapters `host`
   *    has. Give the number when the source is published: the program then runs anew,
   *    bound to it (what was changed in the preview is not carried over);
   *  - "local": the surface numbers revisions itself (a new string is the next one) and
   *    sends effects under those numbers. ONLY for a host without a source authority.
   */
  sourceRevision?: number | "local";
  /** Or: a handle the host pushes chunks into (createSourceStream). Wins over `source`
   *  (and over `sourceRevision`: a stream's runs carry their own). */
  stream?: SourceStream;
  host?: SproutHostAdapters;
  /** The confirmed shared state, when the host has it at mount. */
  initialState?: { revision: number; state: Record<string, JsonValue> };
  limits?: SurfaceLimits;
  compiler?: CompilerFeatures;
  /** "immediate" (default): a chunk's frame is committed inside the push. "coalescePerFrame":
   *  at most one compile + render per animation frame while streaming. */
  scheduling?: "immediate" | "coalescePerFrame";
  /**
   * The host's trusted motion policy: true = reduce, false = do not. Absent: the
   * platform's preference (`environment.prefersReducedMotion`, the browser's
   * prefers-reduced-motion), followed when it changes. Under reduction the guest's
   * requestAnimationFrame callbacks pause, `useReducedMotion()` is true, CSS animations
   * and transitions inside the block are off (a host rule above every guest style) and
   * SVG SMIL elements are not drawn. Catalog components adapt by their own means.
   * Managed animation paths only: a program can still change its picture from a timer.
   */
  reducedMotion?: boolean;
  /** Clock, frames, timers, visibility. Default: the browser's. */
  environment?: SproutEnvironment;
  /** Every diagnostic of every call (also the renderer's own: a refused event, a blocked link, a render error). */
  onDiagnostics?(diagnostics: readonly Diagnostic[], info: { surfaceId: string; kind: SproutCallKind | "renderer" }): void;
  onTiming?(timing: SproutTiming): void;
  /** Every session result, after its frame was committed. `info` says which source
   *  revision the surface's program is of, in the host's terms (SproutResultInfo). */
  onResult?(result: FrameResult, kind: SproutCallKind, info: SproutResultInfo): void;
  /** The block's timers were paused for being over their time budget, or resumed. */
  onPausedChange?(paused: boolean): void;
  onLog?(level: string, message: string): void;
  /** The frame's label slot: where this content comes from. */
  label?: ReactNode;
  footer?: ReactNode;
  maxHeight?: SproutFrameProps["maxHeight"];
  className?: string;
  /** A host's own notice for a node that cannot be drawn (localization). */
  renderNotice?(info: NoticeInfo): ReactNode;
  /** A host's own text for the block's error state. Default: the diagnostics' messages. */
  renderProblems?(problems: readonly Diagnostic[], state: ProblemState): ReactNode;
  /** A host's own notice for a shared-state request without an answer (ruling 5). It must
   *  offer `retry` (the same request again). Default: an English sentence and a button. */
  renderUncertain?(info: { attempts: number; retry(): void }): ReactNode;
  /** A host's own words for the label of a block whose state is ephemeral (host.ephemeral).
   *  The label itself cannot be removed: null / undefined gives the default sentence. */
  renderEphemeralNote?(): ReactNode;
  /** A host's own text for a block that is still being generated (default: an English sentence). Return null for none. */
  renderPreviewNote?(): ReactNode;
}

/** What the block's status line is about. */
export interface ProblemState {
  status: SurfaceStatus;
  inert: boolean;
  /** Why the picture does not respond, when it does not (@genui/session InertReason). */
  inertReason: InertReason | null;
  hasTree: boolean;
}

interface View {
  frame: SurfaceFrame | null;
  status: SurfaceStatus;
  inert: boolean;
  inertReason: InertReason | null;
  /** The picture is an earlier preview than the text received (FrameResult.stalePreview). */
  stalePreview?: boolean;
  /** A shared-state request has no answer (FrameResult.uncertain). */
  uncertain?: { operationId: string; attempts: number } | null;
  /** What the block's error state shows. */
  problems: readonly Diagnostic[];
}

const EMPTY_VIEW: View = { frame: null, status: "empty", inert: false, inertReason: null, problems: [] };

/** What a person is told when the picture does not respond (ruling 13: never a block that looks live and drops clicks). */
const INERT_TEXT: Record<InertReason, string> = {
  "final-invalid": "This block could not be finished. What is shown is its last preview and does not respond.",
  "frame-rejected": "This block's last update could not be shown. What is shown is the picture before it and does not respond until the block updates again.",
  "source-replaced": "A new version of this block is being generated. What is shown is the previous one and does not respond.",
  "stale-preview": "Still being generated. What is shown is an earlier preview and does not respond until the next one is drawn.",
  "source-cancelled": "Generation was stopped. What is shown is an unfinished preview, not the finished block, and does not respond.",
  "source-error": "Generation failed before it was complete. What is shown is an unfinished preview, not the finished block, and does not respond.",
  disposed: "This block is closed.",
};
/** Ruling 2 / 3: a preview says that it is one. */
/** Ruling 15(8): an ephemeral adapter is labelled. */
const EPHEMERAL_NOTE = "Only in this window: what you change here is not saved and not shared.";
const PREVIEW_NOTE = "Still being generated: nothing is saved or sent yet, and what you change here may reset when it is finished.";

/** Diagnostics that mean the block is not what its author meant (shown in the frame's
 *  status line). The others (a dropped prop, a suppressed effect) only go to onDiagnostics. */
const PROBLEM_CODES = new Set(["COMPILE_ERROR", "NO_ROOT_COMPONENT", "RUNTIME_ERROR", "INTERRUPTED", "ENGINE_FAILED", "UNSUPPORTED_PROTOCOL", "INVALID_FRAME", "TREE_TOO_DEEP", "TREE_TOO_LARGE", "LIMIT_EXCEEDED", "SOURCE_GAP", "SOURCE_CONFLICT", "SOURCE_DIGEST_MISMATCH", "SOURCE_ABANDONED", "TIMERS_PAUSED", "INVALID_EVENT", "STATE_UNCERTAIN"]);

/**
 * A preview's anchors have no address in the document. These are the attributes taken
 * off an anchor that has one anyway; what was taken off is kept by the surface in memory
 * (a Map of its own, keyed by the element) and is never written back.
 */
const HELD_ATTRIBUTES = ["href", "xlink:href", "target"] as const;
type HeldLink = Partial<Record<(typeof HELD_ATTRIBUTES)[number], string>>;
/** On an anchor whose address is held: for the host's CSS and for a reader of the DOM.
 *  A fixed value, written by the surface; never an input (and a guest cannot write it:
 *  renderTree leaves out every `data-sprout-*` attribute of a guest element). */
const HELD_MARK = "data-sprout-link-held";
/** What is a link in a document: an anchor (HTML or SVG) and an image map's area. */
const LINKS = "a, area";
const spaceOf = (binding: SourceBinding): SproutRevisionSpace => (typeof binding === "number" ? "authority" : binding === "local" ? "local" : "preview");

const firstLine = (e: unknown): string => (e instanceof Error ? e.message : String(e)).split("\n")[0]!.slice(0, 300);

/** What React itself refuses (an attribute it throws on, a component that throws) must
 *  not take the host's tree down: the block shows its error state instead. */
class Boundary extends Component<{ resetKey: unknown; onError(message: string): void; fallback: ReactNode; children: ReactNode }, { failedKey: unknown; failed: boolean }> {
  state = { failedKey: null as unknown, failed: false };
  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }
  componentDidCatch(error: Error): void {
    this.setState({ failedKey: this.props.resetKey });
    this.props.onError(firstLine(error));
  }
  render(): ReactNode {
    if (this.state.failed && (this.state.failedKey === null || this.state.failedKey === this.props.resetKey)) return this.props.fallback;
    return this.props.children;
  }
  componentDidUpdate(): void {
    // Another tree: try again.
    // oxlint-disable-next-line react/no-did-update-set-state -- Reset the error boundary when resetKey changes.
    if (this.state.failed && this.state.failedKey !== null && this.state.failedKey !== this.props.resetKey) this.setState({ failed: false, failedKey: null });
  }
}

const PROBLEM_STYLE = { color: "var(--sprout-danger, #b42318)" } as const;

function Problems({ problems, view, render }: { problems: readonly Diagnostic[]; view: ProblemState; render?: SproutSurfaceProps["renderProblems"] }): ReactNode {
  const custom = render?.(problems, view);
  if (custom !== undefined && custom !== null) return custom;
  return (
    <div data-sprout-problems="" role="status" style={PROBLEM_STYLE}>
      {view.inertReason !== null ? <div data-sprout-inert-reason={view.inertReason}>{view.hasTree ? INERT_TEXT[view.inertReason] : view.inertReason === "source-cancelled" ? "Generation was stopped before anything could be shown." : view.inertReason === "source-error" ? "Generation failed before anything could be shown." : "This block could not be shown."}</div> : null}
      {problems.map((problem, index) => (
        // oxlint-disable-next-line react/no-array-index-key -- A list of messages that is replaced as a whole.
        <div key={index} data-code={problem.code}>
          {problem.code}
          {problem.line === undefined ? "" : ` (line ${problem.line})`}: {problem.message}
        </div>
      ))}
    </div>
  );
}

function SurfaceInner(props: SproutSurfaceProps): ReactNode {
  const { engine, surfaceId, surfaceGeneration, catalog, components, profile = "portable/1", primitivesVersion, source, sourceRevision, stream, scheduling = "immediate", renderNotice } = props;
  const environment = props.environment ?? defaultEnvironment();
  const [view, setView] = useState<View>(EMPTY_VIEW);
  const [paused, setPaused] = useState(false);
  // Ids of this block's elements (gradients, clip paths, <style> scope) get this prefix.
  const reactId = useId();
  const idPrefix = useMemo(() => `gu${reactId.replace(/[^A-Za-z0-9]/g, "")}-`, [reactId]);

  const surfaceRef = useRef<Surface | null>(null);
  const schedulerRef = useRef<TickScheduler | null>(null);
  /** The frame the DOM shows (or is being committed to show): what an event comes from. */
  const committed = useRef<SurfaceFrame | null>(null);
  const viewRef = useRef<View>(EMPTY_VIEW);
  const rootRef = useRef<HTMLDivElement | null>(null);
  /** The surface's own count, for "local" and "preview" (never used for the host's revisions). */
  const revisionRef = useRef(0);
  // Whose numbers the source's revisions are: the stream's current run says it, or the prop.
  // A stream's binding changes outside React (start / reset / publish): `rebind` renders again.
  const [instance, rebind] = useState(0);
  const space = spaceOf(stream ? stream.sourceRevision : sourceRevision);
  const spaceRef = useRef(space);
  spaceRef.current = space;
  /** The link gate (declared below), for the effect handler above it. */
  const openLinkRef = useRef<(url: string, from: "link" | "guest") => void>(() => {});
  /** > 0 while a call runs inside a React lifecycle: its frames are set, not flushed. */
  const inLifecycle = useRef(0);
  // Callbacks and adapters in a ref: the surface outlives any single render.
  const latest = useRef(props);
  useLayoutEffect(() => {
    latest.current = props;
  });

  const report = useCallback((diagnostics: readonly Diagnostic[], kind: SproutCallKind | "renderer") => {
    if (diagnostics.length) latest.current.onDiagnostics?.(diagnostics, { surfaceId: latest.current.surfaceId, kind });
  }, []);

  /** A session result: commit its frame, then hand on diagnostics, timing and effects, then arm the timers. */
  const apply = useCallback((result: FrameResult, kind: SproutCallKind, sessionMs: number, surface: Surface) => {
    if (surfaceRef.current !== surface) return;
    const before = viewRef.current;
    // Also what stopped a save, an action or a link for want of a host adapter (15(8), 15(9)).
    const found = result.diagnostics.filter((d) => PROBLEM_CODES.has(d.code) || (d.code === "UNSUPPORTED_CAPABILITY" && (d.phase === "state" || d.phase === "action")));
    // The error state follows the last call that said something about the block: a
    // source call always (it clears what a previous source left), another call when it
    // found a problem or drew a frame.
    const isSource = kind === "source" || kind === "append" || kind === "finish" || kind === "abandon" || kind === "deferred";
    const problems = isSource || found.length > 0 || result.changed ? found : before.problems;
    const next: View = { frame: result.frame ?? before.frame, status: result.status, inert: result.inert, inertReason: result.inertReason ?? null, stalePreview: result.stalePreview === true, uncertain: result.uncertain ? (before.uncertain && before.uncertain.operationId === result.uncertain.operationId && before.uncertain.attempts === result.uncertain.attempts ? before.uncertain : { operationId: result.uncertain.operationId, attempts: result.uncertain.attempts }) : null, problems: problems.length === 0 && before.problems.length === 0 ? before.problems : problems };
    let commitMs = 0;
    if (next.frame !== before.frame || next.status !== before.status || next.inert !== before.inert || next.inertReason !== before.inertReason || next.stalePreview !== (before.stalePreview === true) || next.uncertain !== (before.uncertain ?? null) || next.problems !== before.problems) {
      viewRef.current = next;
      committed.current = next.frame;
      const t0 = environment.now();
      if (inLifecycle.current > 0) setView(next);
      else flushSync(() => setView(next));
      commitMs = environment.now() - t0;
    }
    const now = latest.current;
    report(result.diagnostics, kind);
    now.onTiming?.({ kind, sessionMs, commitMs: result.changed ? commitMs : 0, changed: result.changed });
    const shown = spaceRef.current === "authority" ? (next.frame?.envelope.sourceRevision ?? null) : null;
    now.onResult?.(result, kind, { revisionSpace: spaceRef.current, sourceRevision: shown });
    for (const effect of result.effects) handleEffect(effect, surface);
    schedulerRef.current?.arm();
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- handleEffect is declared below and only reads refs.
  }, [environment, report]);

  /** Run one session call and apply its result. The session does not throw for what a
   *  source, a guest or a receipt did; if anything throws anyway it stays in the block. */
  const call = useCallback((kind: SproutCallKind, surface: Surface, run: (surface: Surface) => FrameResult): FrameResult | null => {
    if (surfaceRef.current !== surface) return null;
    const t0 = environment.now();
    let result: FrameResult;
    try {
      result = run(surface);
    } catch (e) {
      report([{ code: "ENGINE_FAILED", phase: "engine", message: firstLine(e), origin: "host" }], kind);
      return null;
    }
    apply(result, kind, environment.now() - t0, surface);
    return result;
  }, [apply, environment, report]);

  const handleEffect = (effect: Effect, surface: Surface): void => {
    const host = latest.current.host;
    const alive = () => surfaceRef.current === surface;
    if (effect.type === "proposeState" || effect.type === "initState") {
      const reply = (receipt: StateReceipt) => {
        if (alive()) call("state", surface, (s) => s.applyState(receipt));
      };
      // No adapter (it was there at mount and is gone): refused, never accepted locally.
      if (host?.proposeState) host.proposeState(effect, reply);
      else if (effect.type === "proposeState") reply({ type: "denied", operationId: effect.operationId, code: "UNSUPPORTED_CAPABILITY", local: true });
    } else if (effect.type === "emitAction") {
      const reply = (receipt: ResultReceipt) => {
        if (alive()) call("result", surface, (s) => s.applyResult(receipt));
      };
      if (host?.emitAction) host.emitAction(effect, reply);
      else reply({ requestId: effect.requestId, status: "unsupported" });
    } else if (effect.type === "navigate") {
      // The same gate as a link of the tree (below): one way to the host's openLink.
      openLinkRef.current(effect.url, "guest");
    }
  };

  // ---- the surface: made at mount, disposed at unmount --------------------------------
  const limitsKey = JSON.stringify(props.limits ?? null);
  // Which adapters exist is part of what the surface IS (its capabilities): a host that
  // adds or removes one gets a new surface.
  // A preview (no source revision) has none, whatever the host gave: nothing leaves it.
  const sends = space !== "preview";
  const hasState = sends && typeof props.host?.proposeState === "function";
  const hasAction = sends && typeof props.host?.emitAction === "function";
  const hasNavigation = sends && typeof props.host?.openLink === "function";
  const withheld = !sends && (typeof props.host?.proposeState === "function" || typeof props.host?.emitAction === "function" || typeof props.host?.openLink === "function");
  const incremental = props.compiler?.incremental ?? true;
  const cells = props.compiler?.cells ?? false;
  useLayoutEffect(() => {
    inLifecycle.current++;
    let surface: Surface | null = null;
    try {
      const now = latest.current;
      const created = engine.createSurface({
        // What the host gave an adapter for; the rest is unavailable, not simulated.
        adapters: { state: hasState, action: hasAction, navigation: hasNavigation },
        surfaceId,
        ...(surfaceGeneration === undefined ? {} : { surfaceGeneration }),
        catalog,
        profile,
        ...(primitivesVersion === undefined ? {} : { primitivesVersion }),
        idPrefix,
        ...(now.limits ? { limits: now.limits } : {}),
        ...(now.initialState ? { initialState: now.initialState } : {}),
        compiler: { incremental, cells },
        ...(scheduling === "coalescePerFrame" ? { scheduling: coalescePerFrame(environment) } : {}),
        host: {
          now: () => environment.now(),
          log: (level, message) => latest.current.onLog?.(level, message),
          resolveResource: (url, kind) => latest.current.host?.resolveResource?.(url, kind, { surfaceId: latest.current.surfaceId }) ?? null,
          ...(now.host?.resourcePolicy ? { resourcePolicy: now.host.resourcePolicy } : {}),
          ...(now.host?.publicClasses ? { publicClasses: now.host.publicClasses } : {}),
          // A coalesced source update: its frame comes here, from a frame callback.
          onFrame: (result) => apply(result, "deferred", 0, created),
        },
      });
      surface = created;
      surfaceRef.current = created;
      schedulerRef.current = createTickScheduler(
        created,
        environment,
        (result, ms) => apply(result, "tick", ms, created),
        (isPaused) => {
          setPaused(isPaused);
          latest.current.onPausedChange?.(isPaused);
        },
      );
      viewRef.current = EMPTY_VIEW;
      committed.current = null;
      setView(EMPTY_VIEW);
      // Said once per surface: the host's adapters are there and this surface does not use them.
      if (withheld) report([{ code: "EFFECT_SUPPRESSED", phase: "engine", message: "this surface has no source revision: it is a preview. Shared state, actions and links are not sent until the source is given with its revision (sourceRevision, or a stream run bound to one)", origin: "host" }], "renderer");
    } catch (e) {
      // What the host asked for is known not to exist here (a primitives version): that is
      // said as what it is, and nothing is drawn. Only what is not such a refusal is ENGINE_FAILED.
      const unsupported = e instanceof Error && (e as { code?: unknown }).code === "UNSUPPORTED_CAPABILITY";
      const problem: Diagnostic = { code: unsupported ? "UNSUPPORTED_CAPABILITY" : "ENGINE_FAILED", phase: "engine", message: firstLine(e), origin: "host" };
      viewRef.current = { ...EMPTY_VIEW, status: "final-invalid", inert: true, inertReason: "final-invalid", problems: [problem] };
      setView(viewRef.current);
      report([problem], "renderer");
    } finally {
      inLifecycle.current--;
    }
    return () => {
      // The guest goes, and every timer in it; nothing of the host's may fire after.
      schedulerRef.current?.cancel();
      schedulerRef.current = null;
      surfaceRef.current = null;
      committed.current = null;
      surface?.dispose();
    };
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- limitsKey stands for props.limits; initialState is read once, at creation.
  }, [engine, surfaceId, surfaceGeneration, catalog, profile, primitivesVersion, idPrefix, limitsKey, incremental, cells, scheduling, environment, space, instance, apply, report]);

  // ---- source -> the surface --------------------------------------------------------------
  // Declared after the effect above and with its dependencies: it runs again for a new surface.
  useLayoutEffect(() => {
    const surface = surfaceRef.current;
    if (!surface) return;
    // The host's number unchanged; the surface's own count only where there is no authority.
    const numberOf = (binding: SourceBinding): number => (typeof binding === "number" ? binding : ++revisionRef.current);
    if (!stream) {
      if (source === undefined || source.trim() === "") return;
      const revision = numberOf(sourceRevision);
      inLifecycle.current++;
      try {
        call("source", surface, (s) => s.setSource({ revision, source, finished: true }));
      } finally {
        inLifecycle.current--;
      }
      return;
    }
    // The run this effect reads, by its binding AT THIS MOMENT. A run of another space
    // than the surface was made for (it began between the render and this effect) is not
    // fed to it: the surface is made again for it, and that effect reads the handle.
    let binding: SourceBinding = stream.sourceRevision;
    if (spaceOf(binding) !== space) {
      rebind((n) => n + 1);
      return;
    }
    // The handle's run this effect reads. A session call hands results to the host's
    // callbacks, and a callback may start another run on the handle: every step below
    // that follows such a call looks again and does nothing more for a run that is gone.
    // `handleRun`: the handle's run (its local count) that `revision` below stands for.
    const readAt = stream.revision;
    let handleRun = readAt;
    let revision = numberOf(binding);
    // The session knows this revision (something of it was given to it).
    let begun = false;
    // The revision on screen ended as cancelled / error.
    let ended = false;
    // A run began that this session surface cannot take (see "reset" below): nothing more
    // is fed from here; the surface that replaces this one reads the handle from its start.
    let handedOver = false;
    /** The revision's stream ended without a completion: terminal, read-only, never "generating". */
    const abandon = (state: "cancelled" | "error", message: string | undefined) => {
      const of = handleRun;
      const mine = revision;
      // A revision of which nothing arrived yet is made known first, so that it can end.
      if (!begun) call("source", surface, (s) => s.setSource({ revision: mine, source: stream.text, finished: false }));
      // That call's callbacks started another run on the handle: this end is not that run's.
      if (handleRun !== of || stream.revision !== of) return;
      begun = true;
      ended = true;
      call("abandon", surface, (s) => s.abandonSource({ revision, state, ...(message === undefined ? {} : { message }) }));
    };
    // What the handle already holds: at once, in this commit. Also its end: a surface
    // that mounts after a cancel shows the cancelled preview, not a running one.
    if (stream.text !== "" || stream.state !== "open") {
      inLifecycle.current++;
      try {
        const text = stream.text;
        if (text !== "") {
          call("source", surface, (s) => s.setSource({ revision, source: text, finished: false }));
          begun = true;
        }
        if (stream.revision === readAt) {
          if (stream.state === "finished") call("finish", surface, (s) => (text === "" ? s.setSource({ revision, source: text, finished: true }) : s.finishSource({ revision, ...stream.finishCheck })));
          else if (stream.state !== "open") abandon(stream.state, stream.message);
        }
      } finally {
        inLifecycle.current--;
      }
    }
    // A callback of the calls above moved the handle on before this effect subscribed: it
    // was not told. Read the handle again from its start (a new session surface).
    if (stream.revision !== readAt) {
      rebind((n) => n + 1);
      return;
    }
    return stream.subscribe((event) => {
      if (handedOver) return;
      if (event.type === "reset") {
        // The new run's binding is the event's: fixed when the run started, not read later.
        const next: SourceBinding = event.sourceRevision;
        // Another space (a preview that got its revision, an authority's run after a local
        // one): its numbers are not this session surface's. And the SAME host revision
        // again after it ended here as cancelled / failed (a reconnect of that revision):
        // the session keeps an abandoned revision terminal. Both: a new session surface.
        if (spaceOf(next) !== space || (typeof next === "number" && next === binding && ended)) {
          handedOver = true;
          // Outside React (a transport callback): at once, like a frame, so that the new
          // surface is there for the run's first text.
          if (inLifecycle.current > 0) rebind((n) => n + 1);
          else flushSync(() => rebind((n) => n + 1));
          return;
        }
        handleRun = stream.revision;
        binding = next;
        revision = numberOf(next);
        begun = false;
        if (ended) {
          // A new run after a stopped or failed one: the block must stop saying
          // "generation was stopped" NOW, not when the new run's first text arrives
          // (seen in Chromium: seconds of "stopped" beside the page's "generating").
          // The new revision is made known with no text yet: the old preview stays as
          // the previous picture, read-only, of a source that is being replaced.
          ended = false;
          begun = true;
          call("source", surface, (s) => s.setSource({ revision, source: "", finished: false }));
        }
      } else if (event.type === "append") {
        begun = true;
        call("append", surface, (s) => s.appendSource({ revision, offset: event.offset, text: event.text }));
      } else if (event.type === "cancelled" || event.type === "error") abandon(event.type, event.message);
      else {
        const check: { digest?: string; length?: number } = {};
        if (event.digest !== undefined) check.digest = event.digest;
        if (event.length !== undefined) check.length = event.length;
        call("finish", surface, (s) => s.finishSource({ revision, ...check }));
      }
    });
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- The first list is the surface's identity (see the effect above).
  }, [engine, surfaceId, surfaceGeneration, catalog, profile, primitivesVersion, idPrefix, limitsKey, incremental, cells, scheduling, environment, space, instance, apply, report, source, sourceRevision, stream, call]);

  // ---- confirmed state from elsewhere -----------------------------------------------------
  const subscribeState = props.host?.subscribeState;
  useLayoutEffect(() => {
    const surface = surfaceRef.current;
    if (!surface || !subscribeState) return;
    // A host may answer with the state it has from inside subscribe: still a lifecycle.
    inLifecycle.current++;
    try {
      return subscribeState(surfaceId, (receipt) => call("state", surface, (s) => s.applyState(receipt)));
    } finally {
      inLifecycle.current--;
    }
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- As above: the first list is the surface's identity.
  }, [engine, surfaceId, surfaceGeneration, catalog, profile, primitivesVersion, idPrefix, limitsKey, incremental, cells, scheduling, environment, space, instance, apply, report, subscribeState, call, hasState, hasAction, hasNavigation]);

  // ---- motion: the host's policy, or the platform's preference -------------------------------
  const [systemReduced, setSystemReduced] = useState(() => environment.prefersReducedMotion?.() ?? false);
  useLayoutEffect(() => {
    const read = () => setSystemReduced(environment.prefersReducedMotion?.() ?? false);
    read();
    return environment.onReducedMotionChange?.(read);
  }, [environment]);
  const reducedMotion = props.reducedMotion ?? systemReduced;
  const motionOf = useRef<{ surface: Surface | null; reduced: boolean }>({ surface: null, reduced: false });
  // The guest is told in the same commit: its frame (a static pose) and the host's
  // CSS rule arrive together. Runs again for a new surface.
  useLayoutEffect(() => {
    const surface = surfaceRef.current;
    if (!surface) return;
    // A new surface starts without reduction: it is told only what differs.
    if (motionOf.current.surface !== surface) motionOf.current = { surface, reduced: false };
    if (motionOf.current.reduced === reducedMotion) return;
    motionOf.current.reduced = reducedMotion;
    inLifecycle.current++;
    try {
      call("motion", surface, (s) => s.setVisibility({ reducedMotion }));
      schedulerRef.current?.arm();
    } finally {
      inLifecycle.current--;
    }
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- The first list is the surface's identity (see the effects above).
  }, [engine, surfaceId, surfaceGeneration, catalog, profile, primitivesVersion, idPrefix, limitsKey, incremental, cells, scheduling, environment, space, instance, apply, report, hasState, hasAction, hasNavigation, reducedMotion, call]);

  // ---- visibility: off screen or in a hidden tab nothing ticks ------------------------------
  useLayoutEffect(() => {
    const surface = surfaceRef.current;
    const root = rootRef.current;
    if (!surface || !root) return;
    let visible = true;
    const update = () => {
      if (surfaceRef.current !== surface) return;
      surface.setVisibility({ visible, foreground: environment.isForeground?.() ?? true });
      schedulerRef.current?.arm();
    };
    const stopObserving = environment.observeVisibility?.(root, (isVisible) => {
      visible = isVisible;
      update();
    });
    const stopListening = environment.onForegroundChange?.(update);
    if (environment.isForeground && !environment.isForeground()) update();
    return () => {
      stopObserving?.();
      stopListening?.();
    };
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- As above.
  }, [engine, surfaceId, surfaceGeneration, catalog, profile, primitivesVersion, idPrefix, limitsKey, incremental, cells, scheduling, environment, space, instance, apply, report]);

  // ---- DOM event -> guest handler -> (maybe) a new frame, inside the event's task ------------
  const dispatch = useCallback<Dispatch>((node, name, payload) => {
    const surface = surfaceRef.current;
    const frame = committed.current;
    const binding = Object.hasOwn(node.e, name) ? node.e[name] : undefined;
    if (!surface || !frame || !binding) return false;
    if (viewRef.current.inert) {
      // The picture on screen is not live (a failed finish, a rejected frame): nothing of it is sent.
      report([{ code: "STALE_EVENT", phase: "event", message: `the block is not interactive right now: "${name}" was not sent`, nodeId: node.i, origin: "host" }], "renderer");
      return false;
    }
    const generation = latest.current.surfaceGeneration;
    const result = call("dispatch", surface, (s) =>
      s.dispatch({ surfaceId: latest.current.surfaceId, ...(generation === undefined ? {} : { surfaceGeneration: generation }), epoch: binding.e, frameRevision: frame.envelope.frameRevision, nodeId: node.i, name, handler: binding.h, args: payload.args }),
    );
    // Not delivered: a text field keeps what was typed (textInput.tsx). The same when the
    // frame the event led to was refused (a controlled value over its limit, ruling 4):
    // the old picture stays, read-only, and the native field keeps its uncommitted text
    // instead of being set back to the old picture's value.
    return result !== null && !result.diagnostics.some((d) => d.code === "INVALID_EVENT" || d.code === "STALE_EVENT") && !(result.inert && result.inertReason === "frame-rejected" && !result.changed);
  }, [call, report]);

  // THE gate to the host's openLink: an <a> of the tree, a catalog component's anchor or
  // its own call (useSproutSurface().openLink) and the guest's raft.openLink all end
  // here, and nothing else calls the adapter. A preview (no source revision) opens
  // nothing by any of them, whatever adapter the host has: the same refusal the session
  // gives the guest's raft.openLink there (UNSUPPORTED_CAPABILITY, phase "action").
  const openLink = useCallback((url: string, from: "link" | "guest" = "link") => {
    if (viewRef.current.inert) return;
    if (!isSafeUrl(url)) report([{ code: "LINK_BLOCKED", phase: "action", message: `not an http(s) URL: ${url.slice(0, 200)}`, origin: "host" }], "renderer");
    else if (spaceRef.current === "preview") report([{ code: "UNSUPPORTED_CAPABILITY", phase: "action", message: "the link was not opened: this surface is a preview without a source revision (nothing is sent or opened from it)", origin: "host" }], "renderer");
    else if (!latest.current.host?.openLink) report([{ code: "UNSUPPORTED_CAPABILITY", phase: "action", message: "the link was not opened: this surface has no host adapter for navigation", origin: "host" }], "renderer");
    else latest.current.host.openLink(url, { surfaceId: latest.current.surfaceId, from });
  }, [report]);
  openLinkRef.current = openLink;

  // ---- links ----------------------------------------------------------------------------
  // A link never navigates the page, whatever drew it (an <a> / <area> of the tree, a
  // catalog component's anchor): its activation is stopped at the root, before any
  // handler, and the URL goes to the gate above. The guest's own click handler on the
  // element still runs. `click` is also what a keyboard activation and a click with a
  // modifier key are; `auxclick` is the middle button. `target` has nothing to act on.
  //
  // In a PREVIEW no link has an address in the document, so that what the browser does
  // with a link by itself, past any handler (the context menu's "open in a new tab", a
  // drag to the tab bar, the status bar), has nothing to follow. Three layers, none of
  // which trusts the document:
  //   1. by construction: an anchor of the tree is rendered without href / target
  //      (renderTree, `linksHeld`), and a catalog component that draws its own anchor
  //      gets the same from `useSproutSurface().linkProps(href)`;
  //   2. a backstop for trusted components that write a raw <a href> anyway, at any
  //      time (their own state update, an effect, lazy content): every commit of the
  //      surface and a MutationObserver on the root take href / xlink:href / target off
  //      (`neutralise`), before a task in which a person could act on it;
  //   3. guards that do not depend on timing: pointerdown, mousedown, contextmenu,
  //      focus, keydown and dragstart, captured at the root, neutralise the anchor they
  //      are on first. React hands a portal's events to its React parents, so an anchor
  //      a component portals out of the root's DOM is guarded here too (and click /
  //      auxclick are stopped for it like for any other).
  // What is taken off, and what an anchor of layer 1 stands for, is kept in `heldLinks`:
  // this surface's memory, keyed by the element, used ONLY to say what a click did not
  // open. Nothing is ever written back to an element: when the surface gets its
  // revision the whole tree is mounted anew (the Boundary's key is the revision space
  // and the instance), so each anchor is written by React, or by its component, from
  // the props of the program that runs then. No attribute name or value comes from the
  // document or from this memory.
  // A WeakMap: it is only ever asked about one element (the one an event is on) and
  // never listed, so it holds no anchor alive. A component that replaces its anchor a
  // thousand times in its own commits leaves nothing behind here. An anchor that leaves
  // the document is also forgotten at once where that is seen (the observer below), and
  // the whole table is thrown away when the surface instance is retired.
  const heldLinks = useRef(new WeakMap<Element, HeldLink>());
  useLayoutEffect(
    () => () => {
      heldLinks.current = new WeakMap();
    },
    [space, instance],
  );
  const holdLink = useCallback((element: Element | null, href: string | undefined) => {
    if (element && href !== undefined) heldLinks.current.set(element, { ...heldLinks.current.get(element), href });
  }, []);
  /** Take the address and the target off one anchor (a preview). */
  const neutralise = useCallback((anchor: Element) => {
    const held = heldLinks.current;
    for (const name of HELD_ATTRIBUTES) {
      const value = anchor.getAttribute(name);
      if (value === null) continue;
      held.set(anchor, { ...held.get(anchor), [name]: value });
      anchor.removeAttribute(name);
    }
    if (held.has(anchor) && !anchor.hasAttribute(HELD_MARK)) anchor.setAttribute(HELD_MARK, "");
  }, []);
  /** The link an event is on, when it is this surface's: inside the root, or in a portal
   *  of one of its components (the event came here through React). Not an anchor of the
   *  host's that the surface itself stands in. */
  const linkOf = (event: SyntheticEvent): Element | null => {
    const target = event.target as Element | null;
    const anchor = target && typeof target.closest === "function" ? target.closest(LINKS) : null;
    if (!anchor) return null;
    return event.currentTarget.contains(target) && !event.currentTarget.contains(anchor) ? null : anchor;
  };
  const interceptLink = useCallback((event: SyntheticEvent) => {
    const anchor = linkOf(event);
    if (!anchor) return;
    event.preventDefault();
    if (spaceRef.current === "preview") neutralise(anchor);
    // In a preview the address is not in the document: it is what the surface holds for this element.
    const kept = anchor.isConnected ? heldLinks.current.get(anchor) : undefined;
    const url = anchor.getAttribute("href") ?? anchor.getAttribute("xlink:href") ?? kept?.href ?? kept?.["xlink:href"] ?? "";
    if (url !== "" && !url.startsWith("#")) openLink(url);
  }, [openLink, neutralise]);
  /** Layer 3: before the browser can do anything with the link under the pointer or the focus. */
  const guardLink = useCallback((event: SyntheticEvent) => {
    if (spaceRef.current !== "preview") return;
    const anchor = linkOf(event);
    if (!anchor) return;
    neutralise(anchor);
    // Enter on a link and a drag of one are the browser's own ways to open it.
    if (event.type === "dragstart" || (event.type === "keydown" && (event as unknown as { key?: string }).key === "Enter")) event.preventDefault();
  }, [neutralise]);
  // Layer 2, with the surface's own commits (also the way back when it has its revision).
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root || space !== "preview") return;
    // Not a preview: nothing is held and NOTHING IS PUT BACK. The tree was mounted anew
    // when the surface left the preview (its key, below), so every anchor in the
    // document is one React wrote from the present props.
    for (const anchor of root.querySelectorAll(LINKS)) neutralise(anchor);
  });
  // Layer 2, between the surface's commits: a component that renders by itself.
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root || space !== "preview" || typeof MutationObserver === "undefined") return;
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        if (record.type === "attributes") {
          if (record.target instanceof Element && record.target.matches(LINKS)) neutralise(record.target);
          continue;
        }
        // An anchor that left the document is not held any more (its element may come
        // back by someone else's hand: it is then an anchor without an address, not a held link).
        for (const node of record.removedNodes) {
          if (!(node instanceof Element)) continue;
          if (node.matches(LINKS)) heldLinks.current.delete(node);
          for (const anchor of node.querySelectorAll(LINKS)) heldLinks.current.delete(anchor);
        }
        for (const node of record.addedNodes) {
          if (!(node instanceof Element)) continue;
          if (node.matches(LINKS)) neutralise(node);
          for (const anchor of node.querySelectorAll(LINKS)) neutralise(anchor);
        }
      }
    });
    observer.observe(root, { subtree: true, childList: true, attributes: true, attributeFilter: [...HELD_ATTRIBUTES] });
    return () => observer.disconnect();
  }, [space, instance, neutralise]);
  const linkProps = useCallback((href: string | undefined, target = "_blank"): SproutLinkProps => {
    if (href === undefined) return { ref: () => {} };
    if (spaceRef.current === "preview") return { [HELD_MARK]: "", ref: (element) => holdLink(element, href) };
    return { href, target, rel: "noopener noreferrer", ref: () => {} };
  }, [holdLink]);
  // Nor does a form submit, whatever drew it.
  const interceptSubmit = useCallback((event: SyntheticEvent) => event.preventDefault(), []);

  const onUndrawable = useCallback((info: NoticeInfo) => {
    report([{ code: "UNSUPPORTED_CAPABILITY", phase: "render", message: `${info.fallback} (this renderer has no implementation for it)`, nodeId: info.nodeId, origin: "host" }], "renderer");
  }, [report]);
  const context = useMemo<RenderContext>(
    () => ({ components, catalog, profile, ...(primitivesVersion === undefined ? {} : { primitivesVersion }), linksHeld: space === "preview", holdLink, dispatch, onUndrawable, reducedMotion, cache: new WeakMap(), ...(renderNotice ? { renderNotice } : {}) }),
    [components, catalog, profile, primitivesVersion, space, holdLink, dispatch, onUndrawable, renderNotice, reducedMotion],
  );
  const surfaceContext = useMemo<SproutSurfaceContext>(() => ({ surfaceId, profile, idPrefix, openLink: (url) => openLink(url, "link"), linksHeld: space === "preview", linkProps }), [surfaceId, profile, idPrefix, openLink, space, linkProps]);

  const onTreeError = useCallback((message: string) => {
    const problem: Diagnostic = { code: "RUNTIME_ERROR", phase: "render", message: `the renderer could not draw the tree: ${message}`, origin: "host" };
    viewRef.current = { ...viewRef.current, problems: [problem] };
    setView(viewRef.current);
    report([problem], "renderer");
  }, [report]);

  const tree = view.frame?.tree ?? null;
  const elements = useMemo(() => (tree ? renderTree(tree, context) : null), [tree, context]);
  const streaming = view.status === "preview";
  // What the completion of an unfinished source reports (a compile error of a prefix, a
  // runtime error of a statement that stops half way: the session marks them
  // `incomplete`) is the normal state of a stream: not shown while it runs. They still
  // go to onDiagnostics. After the finish nothing is marked and nothing is left out.
  const shown = streaming ? view.problems.filter((p) => p.incomplete !== true && p.code !== "COMPILE_ERROR" && p.code !== "NO_ROOT_COMPONENT") : view.problems;
  const problems = shown.length > 0 || view.inertReason !== null ? <Problems problems={shown} view={{ status: view.status, inert: view.inert, inertReason: view.inertReason, hasTree: tree !== null }} render={props.renderProblems} /> : null;
  // A preview with something on screen says that it is a preview (interactions in it are local and may reset).
  // Not beside a read-only picture (the previous version while a new one arrives, an
  // old preview): "what you change here may reset" is false there, and the line that
  // says why it does not respond is already shown (seen side by side in Chromium).
  const previewNote = streaming && tree !== null && !view.inert;
  const customNote = previewNote ? props.renderPreviewNote?.() : undefined;
  const note = previewNote && customNote !== null ? <div data-sprout-preview-note="">{customNote ?? PREVIEW_NOTE}</div> : null;
  // Ruling 5: a write without an answer is said for as long as it lasts, with the way
  // to try the SAME request again. It is not shown as saved and not as failed.
  const retry = useCallback(() => {
    const surface = surfaceRef.current;
    if (surface) call("state", surface, (s) => s.retryState());
  }, [call]);
  const uncertain = view.uncertain ? (
    <div data-sprout-uncertain="" role="status">
      {props.renderUncertain?.({ attempts: view.uncertain.attempts, retry }) ?? (
        <>
          A change was sent and has no answer yet: it is not known whether it was saved. Later changes wait and are not sent.{" "}
          <button type="button" data-sprout-retry="" onClick={retry}>Try again</button>
        </>
      )}
    </div>
  ) : null;
  const ephemeral = props.host?.ephemeral === true ? <div data-sprout-ephemeral-note="">{props.renderEphemeralNote?.() ?? EPHEMERAL_NOTE}</div> : null;
  const status = problems || note || ephemeral || uncertain ? <>{ephemeral}{note}{uncertain}{problems}</> : null;

  return (
    <SproutFrame
      label={props.label}
      status={status}
      footer={props.footer}
      maxHeight={props.maxHeight}
      className={props.className}
      data={{
        "data-sprout-surface": surfaceId,
        "data-sprout-status": view.status,
        "data-sprout-profile": profile,
        // Whose numbers the frame's source revision is (a preview's and a local one's are the surface's own).
        "data-sprout-revision-space": space,
        "data-sprout-primitives": profile === "portable/1" ? (primitivesVersion ?? PRIMITIVES_VERSION) : undefined,
        "data-sprout-inert": view.inert ? (view.inertReason ?? "") : undefined,
        // An old preview: the newest text drew nothing (ruling 7). Not the current frame.
        "data-sprout-stale-preview": view.stalePreview ? "" : undefined,
        "data-sprout-paused": paused ? "" : undefined,
      }}
    >
      {/* The layer order and the host's motion rule: in the document before any guest style of this block. */}
      <style data-sprout-host-style="">{REDUCED_MOTION_CSS}</style>
      <div
        ref={rootRef}
        className={`${idPrefix}scope`}
        data-sprout-tree=""
        data-sprout-streaming={streaming ? "" : undefined}
        // The host's motion rule keys on this (REDUCED_MOTION_CSS): above every guest style.
        data-sprout-reduced-motion={reducedMotion ? "" : undefined}
        // A picture only (a failed finish, a rejected frame, a replaced source): `inert`
        // takes it out of focus, clicks and the accessibility tree; dispatch refuses as
        // well. A text field keeps what was typed (the DOM node stays).
        inert={view.inert}
        aria-disabled={view.inert ? true : undefined}
        style={{ minWidth: 0, containerType: "inline-size", ...(view.inert ? { opacity: 0.6 } : null) }}
        onClickCapture={interceptLink}
        onAuxClickCapture={interceptLink}
        onPointerDownCapture={guardLink}
        onMouseDownCapture={guardLink}
        onContextMenuCapture={guardLink}
        onFocusCapture={guardLink}
        onKeyDownCapture={guardLink}
        onDragStartCapture={guardLink}
        onSubmitCapture={interceptSubmit}
      >
        <SurfaceContext.Provider value={surfaceContext}>
          {/* The key: leaving or entering a preview mounts the tree anew (see "links" above). */}
          <Boundary key={`${space}:${instance}`} resetKey={tree} onError={onTreeError} fallback={null}>
            {elements}
          </Boundary>
        </SurfaceContext.Provider>
      </div>
    </SproutFrame>
  );
}

/**
 * The surface in its frame. Nothing that happens inside (a source that does not
 * compile, a guest that throws, a tree React refuses, a failure of this component
 * itself) throws into the host's tree: the block shows its own error state.
 */
export function SproutSurface(props: SproutSurfaceProps): ReactNode {
  const { onDiagnostics, surfaceId } = props;
  const [crash, setCrash] = useState<string | null>(null);
  const onError = useCallback((message: string) => {
    setCrash(message);
    onDiagnostics?.([{ code: "ENGINE_FAILED", phase: "engine", message: `the surface failed: ${message}`, origin: "host" }], { surfaceId, kind: "renderer" });
  }, [onDiagnostics, surfaceId]);
  const fallback = (
    <SproutFrame
      label={props.label}
      footer={props.footer}
      className={props.className}
      data={{ "data-sprout-surface": surfaceId, "data-sprout-status": "final-invalid", "data-sprout-inert": "" }}
      status={<Problems problems={[{ code: "ENGINE_FAILED", phase: "engine", message: crash ?? "the surface failed" }]} view={{ status: "final-invalid", inert: true, inertReason: "final-invalid", hasTree: false }} render={props.renderProblems} />}
    />
  );
  return (
    <Boundary resetKey={null} onError={onError} fallback={fallback}>
      <SurfaceInner {...props} />
    </Boundary>
  );
}
