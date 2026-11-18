/**
 * The generated interface inside an agent message: a SproutSurface in the host's frame,
 * as this viewer, and the "Details" disclosure under it (how it was delivered, its
 * session calls and timings, its diagnostics, its writes).
 */
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Badge, Button, Skeleton } from "@botiverse/raft-ui";
import { RAFT_UI_CATALOG, RAFT_UI_RENDERERS } from "@genui/catalog-raft-ui";
import type { Diagnostic } from "@genui/protocol";
import { SproutSurface } from "@genui/renderer-react";
import type { ProblemState, SproutCallKind, SproutHostAdapters, SproutResultInfo, SproutTiming } from "@genui/renderer-react";
import type { FrameResult, Prepared } from "@genui/session";
import type { ChatAgentMessage } from "../../../demo-server/src/wire";
import { blockHoldWords } from "../durability";
import type { ServerHold } from "../durability";
import { createPaneHost } from "../hostAdapter";
import type { PaneHost } from "../hostAdapter";
import { PRIMITIVES } from "../primitives";
import { accessWords } from "../access";
import type { AccessCause, ServerConnection } from "../serverClient";
import { TimingStats } from "../timing";
import { GestureBook, INIT_REFUSED, INIT_UNCONFIRMED, NO_NOTICE, checkResultOf, checkWords, dismissNotice, earlierText, noticeText, outcomeOfEvent, reduceNotice, trackAdapters } from "./blockNotice";
import type { CheckResult, NoticeState, Waiting } from "./blockNotice";
import { AlertIcon, ChevronIcon, CloseIcon, EditIcon } from "./icons";
import type { FeedInput } from "./surfaceFeed";
import { canChange } from "./target";

/** What "Check again" can be about: a change, a request to the agent, the interface's own initialisation. */
type CheckKind = "write" | "action" | "init";
const COMPILER = { incremental: true, cells: false } as const;
const SOURCE_KINDS: readonly SproutCallKind[] = ["source", "append", "deferred", "finish"];
const ORDER: readonly SproutCallKind[] = ["source", "append", "deferred", "finish", "dispatch", "tick", "state", "result"];
const MAX_LINES = 40;
/** The tallest an interface may be in a message, px. What is beyond is cut by the frame
 *  (it has no scroller of its own), so this is generous: a long list must stay usable. */
const MAX_BLOCK_HEIGHT = 2400;
const ms = (value: number): string => value.toFixed(value < 10 ? 2 : 1);

/** Diagnostics that are part of an unfinished or stopped source, not news about the interface. */
const expected = (diagnostic: Diagnostic, status: string): boolean => diagnostic.incomplete === true || diagnostic.code === "SOURCE_ABANDONED" || status === "preview" || status === "empty";

/** Why a picture does not respond, in the page's words. The codes are in "Details". */
const INERT: Record<string, [drawn: string, nothing: string]> = {
  "source-cancelled": ["Stopped. This is an unfinished preview: it does not respond and saves nothing.", "Stopped before anything was drawn."],
  "source-error": ["The answer broke off. This is an unfinished preview: it does not respond and saves nothing.", "The answer broke off before anything was drawn."],
  "final-invalid": ["The finished interface could not be run. This is its last preview and it does not respond.", "The finished interface could not be run."],
  "frame-rejected": ["The last update could not be shown. This is the picture before it; it responds again with the next update.", "The interface could not be shown."],
  "source-replaced": ["A new version is being drawn. This is the previous one and it does not respond for the moment.", "A new version is being drawn."],
  "stale-preview": ["Still being written. This is an earlier preview and it does not respond yet.", "Still being written."],
  disposed: ["This interface is closed.", "This interface is closed."],
};
function problemsText(problems: readonly Diagnostic[], state: ProblemState): ReactNode {
  const words = state.inertReason ? INERT[state.inertReason]?.[state.hasTree ? 0 : 1] : null;
  const codes = [...new Set(problems.filter((p) => p.code !== "SOURCE_ABANDONED").map((p) => p.code))];
  if (!words && codes.length === 0) return <span />;
  return (
    <div data-sprout-problems="" role="status" className="chat-problems">
      {words ? <div>{words}</div> : null}
      {codes.length ? <div>{words ? "" : "This interface has a problem. "}See Details ({codes.join(", ")}).</div> : null}
    </div>
  );
}

export interface ChatBlockProps {
  engine: Prepared | null;
  message: ChatAgentMessage;
  input: FeedInput;
  connection: ServerConnection;
  viewerId: string;
  /** The page's adapters that are not this block's own (resources, links). */
  host: SproutHostAdapters;
  /** Older blocks are not kept running by themselves (the page's budget of guest instances). */
  autoLive: boolean;
  /** "Change this interface": the next message is to be about this one. Absent: not offered. */
  onChange?: ((messageId: string) => void) | undefined;
  /** The server is up but takes no changes (durability.ts): the block says that its writes wait. */
  hold?: ServerHold | null | undefined;
}

interface Info {
  status: string;
  nodes: number;
  frames: number;
  epoch: number;
}

/**
 * The frame's height follows its content with a short transition while the interface is
 * being built, so a preview that gains a row slides open instead of jumping (and the
 * timeline's follow-the-end has a moving target it can keep up with). The content is
 * measured (ResizeObserver) and the wrapper is given that height; once built, the
 * wrapper has no height of its own any more.
 */
function GrowBox({ animate, children, attach }: { animate: boolean; children: ReactNode; attach?: ((element: HTMLElement | null) => void) | undefined }) {
  const outer = useRef<HTMLDivElement | null>(null);
  const inner = useRef<HTMLDivElement | null>(null);
  const setInner = useCallback((element: HTMLDivElement | null) => {
    inner.current = element;
    attach?.(element);
  }, [attach]);
  useLayoutEffect(() => {
    const box = outer.current;
    const content = inner.current;
    if (!box || !content) return;
    if (!animate || typeof ResizeObserver === "undefined") {
      // Let the last transition end where the content is, then let go.
      const release = setTimeout(() => void (box.style.height = ""), 220);
      return () => clearTimeout(release);
    }
    const fit = () => void (box.style.height = `${content.offsetHeight}px`);
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(content);
    return () => observer.disconnect();
  }, [animate]);
  return (
    <div ref={outer} className="chat-grow" data-animate={animate ? "" : undefined}>
      <div ref={setInner}>{children}</div>
    </div>
  );
}

function Placeholder({ children }: { children: ReactNode }) {
  return (
    <div className="chat-block-wait" data-testid="block-wait" role="status">
      <Skeleton variant="line" className="h-3 w-2/5" />
      <Skeleton variant="block" className="h-16 w-full" />
      <span className="text-footnote text-foreground-muted">{children}</span>
    </div>
  );
}

export const ChatBlock = memo(function ChatBlock({ engine, message, input, connection, viewerId, host, autoLive, onChange, hold }: ChatBlockProps) {
  const identity = message.surface!;
  const [opened, setOpened] = useState(false);
  const live = autoLive || opened;
  if (!engine) return <Placeholder>Starting the engine…</Placeholder>;
  if (input.kind === "none") return <Placeholder>Drawing the interface…</Placeholder>;
  if (!live) {
    return (
      <div className="chat-block-paused" data-testid="block-paused">
        <span>This interface is resting to keep the page light. Its saved state is on the server.</span>
        <button type="button" className="chat-link" onClick={() => setOpened(true)}>Open it</button>
      </div>
    );
  }
  return <LiveBlock key={`${identity.surfaceId}:${identity.surfaceGeneration}`} engine={engine} message={message} input={input} connection={connection} viewerId={viewerId} host={host} onChange={onChange} hold={hold} />;
});

function LiveBlock({ engine, message, input, connection, viewerId, host, onChange, hold }: Omit<ChatBlockProps, "autoLive" | "engine"> & { engine: Prepared }) {
  const identity = message.surface!;
  const lines = useRef<string[]>([]);
  const dirty = useRef(false);
  // One coordinator per mounted surface (hostAdapter.ts); read once, at mount.
  // What the person is told on the block when something they did in it was refused
  // (blockNotice.ts). Held in a ref and drawn only when the notice itself changes: the
  // outcomes arrive inside the surface's own calls, and almost all of them are successes.
  const noticeState = useRef<NoticeState>(NO_NOTICE);
  const [notice, setNotice] = useState(NO_NOTICE.notice);
  const [earlier, setEarlier] = useState(NO_NOTICE.earlier);
  const noticed = useCallback((next: NoticeState) => {
    const held = noticeState.current;
    noticeState.current = next;
    if (next.notice !== held.notice) setNotice(next.notice);
    if (next.earlier !== held.earlier) setEarlier(next.earlier);
  }, []);
  // Which requests are one gesture is read from the surface's results (onResult below).
  const [book] = useState(() => new GestureBook());
  // The message as it is now, for what is decided when a request is made or answered.
  const messageRef = useRef(message);
  messageRef.current = message;
  /** The changes already said as withdrawn, by operation id (two feeders can name one: the bridge and the session). */
  const [withdrawnSaid] = useState(() => new Set<string>());
  const [firstWithdrawal] = useState(() => (operationId: string): boolean => {
    if (withdrawnSaid.has(operationId)) return false;
    withdrawnSaid.add(operationId);
    if (withdrawnSaid.size > 256) withdrawnSaid.delete(withdrawnSaid.values().next().value!);
    return true;
  });
  /** The source revision the message had when each unanswered request was made (it is in flight from then on). */
  const madeAt = useRef(new Map<string, number>());
  // The requests of this block that have no receipt yet, and whether each was made before or
  // while the page knew that the server takes no changes. Drawn only while there is a hold
  // (or when one of them is answered after one), so ordinary writes add no renders.
  const holdRef = useRef<ServerHold | null>(hold ?? null);
  holdRef.current = hold ?? null;
  const unanswered = useRef(new Map<string, "before" | "during">());
  const heldOnce = useRef(false);
  if (hold) heldOnce.current = true;
  const [, setWaited] = useState(0);
  // "Check again": what came of asking again for a request without an answer (blockNotice.ts,
  // CheckResult). One check is out at a time for the block: a change that was saved WITH a
  // request to the agent is one request of the bridge, and either button asks for it.
  // Three kinds, each with its own result and the cause of ITS check: a change, a request
  // to the agent, and the interface's own initialisation (not the person's doing, another
  // request with another line: it is not merged with the changes).
  const [check, setCheck] = useState<{ write: CheckResult | null; action: CheckResult | null; init: CheckResult | null; writeCause: AccessCause | null; actionCause: AccessCause | null; initCause: AccessCause | null }>({ write: null, action: null, init: null, writeCause: null, actionCause: null, initCause: null });
  const checking = useRef(false);
  /** The requests the block holds as "no answer": the changes, the requests to the agent, and the interface's initialisation (its operation id). */
  const unsure = useRef({
    write: new Set<string>(),
    action: new Set<string>(),
    // The initialisations (by operation id) that got "no answer" (`open`), and those handed
    // over while one of them was open, which wait on it (`behind`: a newer version's own).
    init: { open: new Set<string>(), behind: new Set<string>() },
  });
  /** The initialisation is without an answer (drawn: its line and its "Check again"). */
  const [initOpen, setInitOpen] = useState(false);
  /** The one check the block makes by itself when a snapshot arrives while the initialisation is unanswered was made (for this unanswered initialisation). */
  const askedOnPush = useRef(false);
  /**
   * A snapshot showing a saved state (revision > 0) has arrived since the last initialisation
   * settled. Kept for the order "the snapshot first, then no answer": the page's own echo
   * (not declared, hostAdapter.ts "OWN ECHOES") can arrive BEFORE its request's answer is
   * lost or times out. At that moment nothing is unanswered yet, so the snapshot cannot be
   * the cue to ask again; when the request then becomes unanswered, this says the state has
   * already moved, and the one re-check is asked then (waiting.init, "unsure").
   */
  const stateSeen = useRef(false);
  /** The one check by itself for an unanswered initialisation whose state has moved (onPush, or waiting.init). */
  const askOnceForInit = useRef(() => {
    if (unsure.current.init.open.size === 0 || askedOnPush.current || checking.current || holdRef.current) return;
    askedOnPush.current = true;
    checkInitRef.current(false);
  });
  /** An initialisation that had been without an answer was then refused: the server's code (for "Details"; the line has no code). */
  const [initRefused, setInitRefused] = useState<string | null>(null);
  /** Once, after the check that is out: the next thing to ask again (a server that is back). */
  const afterCheck = useRef<(() => void) | null>(null);
  /** The surface handed a request to the bridge (read around its own retry: did it ask at all?). */
  const handed = useRef(false);
  /**
   * `cause`: for "no-access", why THIS check was declined, as whoever declined it said it at
   * that decision (the bridge, on its answer; the connection, when its own gate stopped the
   * check). It is kept with that check's result and belongs to it alone: the other kind's
   * line, and what the cause is later, do not change it.
   */
  const checked = useCallback((kind: CheckKind, result: CheckResult | null, cause: AccessCause | null = null) => {
    if (result !== "checking") checking.current = false;
    const key = `${kind}Cause` as const;
    setCheck((held) => (held[kind] === result && held[key] === cause ? held : { ...held, [kind]: result, [key]: result === "no-access" ? cause : null }));
    if (result === "checking") return;
    const next = afterCheck.current;
    afterCheck.current = null;
    next?.();
  }, []);
  /**
   * A check that was out came back without an answer: asked and nothing; or the CONNECTION
   * refused the page while it was out (its own gate: the cause is the connection's, read now).
   */
  const without = useCallback((kind: CheckKind) => (connection.accessRefused ? checked(kind, "no-access", connection.accessCause) : checked(kind, "still")), [connection, checked]);
  const [waiting] = useState((): Waiting => ({
    init(operationId: string, how: "handed" | "unsure" | "settled" | "refused", code?: string, cause?: AccessCause, local?: boolean) {
      const { open, behind } = unsure.current.init;
      if (how === "handed") {
        // Handed over while another initialisation is unanswered: it waits on that one, and is unanswered with it.
        if (open.size > 0 && !open.has(operationId)) behind.add(operationId);
        return;
      }
      if (how === "settled") {
        // The surface was given its starting state (created, or the one that exists): nothing of it is unconfirmed any more, whichever initialisation was answered.
        setInitRefused(null);
        askedOnPush.current = false;
        stateSeen.current = false;
        if (open.size + behind.size === 0) return;
        open.clear();
        behind.clear();
        setInitOpen(false);
        return checked("init", null);
      }
      if (how === "refused") {
        // A refusal ends THAT initialisation only (by its operation id).
        //   - `local`: the bridge says it never left the page (a version of the interface that
        //     was itself superseded, a surface that is not bound or is a preview, a suspended
        //     bridge). Not news; whatever is unanswered is still unanswered.
        //   - Not said to be local, and it is the one that HAD no answer (it was handed to the
        //     transport: that is how it came to have none): the refusal of that request. Said,
        //     when nothing waits behind it (its line goes, and silence would read as
        //     "confirmed"); with a newer initialisation behind it, that one's end is the news.
        //   - Not said to be local, and never unanswered: the ordinary life of a surface with a
        //     bridge that does not mark its own refusals; not news.
        const wasUnanswered = open.delete(operationId);
        behind.delete(operationId);
        // Nothing of this initialisation cycle is left open: the next cycle starts with its own one-shot re-check and its own "a snapshot came" mark.
        if (open.size + behind.size === 0) {
          askedOnPush.current = false;
          stateSeen.current = false;
        }
        if (local || !wasUnanswered) {
          // The last thing that was open is gone without a starting state and without news of its own: the line goes with it.
          if (wasUnanswered && open.size + behind.size === 0) {
            setInitOpen(false);
            checked("init", null);
          }
          return;
        }
        if (open.size + behind.size > 0) return;
        setInitRefused(code ?? "");
        setInitOpen(false);
        return checked("init", null);
      }
      setInitRefused(null);
      const first = !open.has(operationId);
      behind.delete(operationId);
      open.add(operationId);
      setInitOpen(true);
      // As for a change: declined by the bridge (its code; for FORBIDDEN the cause frozen on this receipt), or asked and no answer again.
      if (code === "FORBIDDEN") checked("init", "no-access", cause ?? paneRef.current?.suspensionCause() ?? null);
      else if (code === "RETRY_BUDGET_EXHAUSTED") checked("init", checkResultOf(code));
      else if (!first && checking.current) without("init");
      // Newly unanswered, and a snapshot of the saved state came before (its echo, say): ask once, as for a snapshot that comes after.
      else if (first && stateSeen.current) queueMicrotask(() => askOnceForInit.current());
    },
    unsure(request: string, code: string | undefined, cause?: AccessCause) {
      if (!request.startsWith("w:")) return;
      const first = !unsure.current.write.has(request);
      unsure.current.write.add(request);
      // The bridge did not ask the server, and says why by its code (no access; its bounds for asking by itself).
      // FORBIDDEN: the bridge is suspended, and its receipt says for what cause (frozen at that
      // decision). Only a receipt without one (an older bridge) falls back to the bridge's
      // cause read HERE, inside the call in which it declined.
      if (code === "FORBIDDEN") checked("write", "no-access", cause ?? paneRef.current?.suspensionCause() ?? null);
      else if (code === "RETRY_BUDGET_EXHAUSTED") checked("write", checkResultOf(code));
      // Asked, and no answer again. (The first "no answer" of a request is not the result of a check.)
      else if (!first && checking.current) without("write");
    },
    started(request: string) {
      handed.current = true;
      if (!madeAt.current.has(request)) madeAt.current.set(request, messageRef.current.sourceRevision);
      // A request that comes again under its id (a retry) is the request it was.
      if (!unanswered.current.has(request)) unanswered.current.set(request, holdRef.current ? "during" : "before");
      if (holdRef.current) setWaited((n) => n + 1);
    },
    answered(request: string) {
      if (unanswered.current.delete(request) && heldOnce.current) setWaited((n) => n + 1);
      if (unsure.current.write.delete(request)) checked("write", null);
    },
  }));
  const paneRef = useRef<PaneHost | null>(null);
  // One bridge per mounted surface (hostAdapter.ts: the library's shared bridge over this page's connection); made once, at mount.
  const [pane] = useState(() => (connection.token ? createPaneHost({ connection, identity, viewerId, latency: () => 0, log: (entry) => {
    lines.current.push(entry.what);
    if (lines.current.length > MAX_LINES) lines.current.splice(0, lines.current.length - MAX_LINES);
    dirty.current = true;
  }, onPush: (push) => queueMicrotask(() => {
    if (push.revision > 0) stateSeen.current = true;
    // A snapshot of the state arrived, and the initialisation is STILL unanswered (the
    // bridge did not end it by that snapshot: this host declared no guarantee for it, see
    // hostAdapter.ts PUSH_GUARANTEE). The state has moved: the block asks again for the
    // same request by itself, ONCE for this unanswered initialisation and within the
    // bridge's bounds. Not once per snapshot: a busy interface is not a retry loop.
    askOnceForInit.current();
  }), onOutcome: (event, known) => {
    // Whether THIS request was put on the wire comes with the event, taken when the bridge
    // said it (hostAdapter.ts, PaneOutcomeFacts); why the bridge refused one itself is on the
    // event (its frozen suspension cause). The page's access NOW says nothing about either.
    queueMicrotask(() => {
    // How the bridge says a request of the person ended: a result and a code, never words.
    // Taken after the surface has had the receipt (the bridge says it just before it hands the
    // receipt on): what the session withdraws BECAUSE of that receipt is of later clicks and
    // is said first, the answered request then stands beside it as the earlier one.
    if (event.kind === "action") {
      // Which requests to the agent are without an answer (for "Check again"): by the bridge's result, nothing else.
      if (event.result === "uncertain") unsure.current.action.add(event.requestId);
      else if (unsure.current.action.delete(event.requestId)) checked("action", null);
    }
    const outcome = outcomeOfEvent(event, book, { sent: known.sent });
    if (!outcome) return;
    // One withdrawal, one line: the session may list the same change (onResult below).
    if (outcome.kind === "write" && outcome.result === "withdrawn" && !firstWithdrawal(event.kind === "write" ? event.operationId : "")) return void madeAt.current.delete(outcome.request ?? "");
    const made = outcome.request === undefined ? undefined : madeAt.current.get(outcome.request);
    if (outcome.request !== undefined && outcome.result !== "uncertain") madeAt.current.delete(outcome.request);
    // STALE_EVENT says "your source revision is not the present one". That is "replaced
    // while you were using it" only when a new version reached this page since the request
    // was made; when none did, the page does not know why, and says only that it cannot save.
    const replaced = made !== undefined && messageRef.current.sourceRevision !== made;
    const said = outcome.code === "STALE_EVENT" && !replaced ? { ...outcome, code: "STALE_EVENT_NOT_REPLACED" } : outcome;
    noticed(reduceNotice(noticeState.current, said));
    });
  } }) : null));
  paneRef.current = pane;
  useEffect(() => () => pane?.dispose(), [pane]);
  // The bridge's adapters, with a note of which requests are unanswered (for a server that takes no changes).
  const fullHost = useMemo(() => (pane ? { ...host, ...trackAdapters(pane.adapters, waiting) } : host), [host, pane, waiting]);
  // An unconfirmed write is asked again by the surface itself (its own retry); kept to do so when the server is back.
  const retryWrite = useRef<(() => void) | null>(null);
  /**
   * Ask again for the change without an answer: the surface hands the SAME request to the
   * bridge again. What comes of it is told by the bridge (waiting.unsure / answered): it was
   * asked and is still unanswered, or it was not asked, with the bridge's code for why.
   * `byPerson`: the person asked, so the bridge's bounds for asking by itself are opened
   * again for this request first (hostAdapter.ts, `rearm`).
   */
  const checkWrite = useCallback((byPerson: boolean): boolean => {
    if (!pane || checking.current || unsure.current.write.size === 0 || !retryWrite.current) return false;
    checking.current = true;
    checked("write", "checking");
    if (byPerson) {
      // Not opened: the bridge is suspended, and its answer says for what cause.
      const opened = pane.rearm();
      if (!opened.ok) {
        checked("write", "no-access", opened.cause);
        return true;
      }
    }
    handed.current = false;
    retryWrite.current();
    if (!handed.current) {
      // The surface holds no change without an answer any more (it was answered or withdrawn meanwhile): nothing was asked.
      unsure.current.write.clear();
      checked("write", null);
      return false;
    }
    return true;
  }, [pane, checked]);
  /**
   * Ask again for the request to the agent without an answer: the SAME request (id, body,
   * gesture). When the bridge does not ask, it says why by a code, and the person is told
   * that (blockNotice.ts, checkResultOf). Never is another request made in its place.
   */
  const checkAction = useCallback((byPerson: boolean): boolean => {
    if (!pane || checking.current || unsure.current.action.size === 0) return false;
    checking.current = true;
    checked("action", "checking");
    const asked = pane.retryAction(undefined, (receipt) => {
      // Answered: the bridge's outcome (above) clears it. Still none: say so.
      if (receipt.uncertain === true) without("action");
      else checking.current = false;
    }, { byPerson });
    // Declined: by the bridge's code, and for FORBIDDEN by the cause frozen on this very answer.
    if (!asked.ok) checked("action", checkResultOf(asked.code), asked.code === "FORBIDDEN" ? asked.suspensionCause ?? null : null);
    return asked.ok;
  }, [pane, checked, without]);
  /**
   * Ask again for the interface's initialisation: the SAME request the bridge holds (its
   * first one, frozen: id, body, revisions), through the bridge's own recovery for it. The
   * surface has no retry for it (it is not the surface's pending change). The answer comes
   * to the surface as its initialisation's answer (waiting.init above).
   */
  const checkInitRef = useRef<(byPerson: boolean) => boolean>(() => false);
  const checkInit = useCallback((byPerson: boolean): boolean => {
    if (!pane || checking.current || unsure.current.init.open.size === 0) return false;
    checking.current = true;
    checked("init", "checking");
    const asked = pane.retryInit({ byPerson });
    if (!asked.ok) checked("init", checkResultOf(asked.code), asked.code === "FORBIDDEN" ? asked.suspensionCause ?? null : null);
    return asked.ok;
  }, [pane, checked]);
  checkInitRef.current = checkInit;
  /**
   * By itself (a server that is back): what was left without an answer is asked again, each
   * as the SAME request, one after the other: the initialisation first (everything else
   * waits on it), then the change, then the request to the agent.
   */
  const checkAll = useCallback(() => {
    // A check is out (the person's own): this one follows it.
    if (checking.current) return void (afterCheck.current = () => again.current());
    const steps = [() => checkInit(false), () => checkWrite(false), () => checkAction(false)];
    const from = (index: number): void => {
      for (let step = index; step < steps.length; step++) {
        let went = false;
        // When this step's result is in (also: at once, inside the call), the next one is asked.
        afterCheck.current = () => {
          went = true;
          from(step + 1);
        };
        if (steps[step]!() || went) return;
        afterCheck.current = null;
      }
    };
    from(0);
  }, [checkInit, checkWrite, checkAction]);
  /**
   * The person pressed "Check again". While the server does not accept this page nothing of
   * the request is sent: the server is asked first whether it accepts the page again (a read
   * of its health), and only then is the request asked for.
   */
  const press = useCallback((kind: CheckKind) => {
    if (checking.current) return;
    const ask = () => void (kind === "init" ? checkInit(true) : kind === "write" ? checkWrite(true) : checkAction(true));
    if (!connection.accessRefused) return ask();
    checking.current = true;
    checked(kind, "checking");
    void connection.probeAccess().then((accepted) => {
      // The connection's own gate: the server does not accept the page, for the cause that stands now.
      if (!accepted) return checked(kind, "no-access", connection.accessCause);
      checking.current = false;
      ask();
    });
  }, [connection, checked, checkInit, checkWrite, checkAction]);
  const again = useRef(checkAll);
  again.current = checkAll;
  // The server does not accept this page's access token (ServerConnection.accessRefused): the pane sends nothing.
  // And why (the cause of the refusal that stands; null: accepted): the line under the block is said by it (access.ts).
  const [accessCause, setAccessCause] = useState<AccessCause | null>(connection.accessRefused ? connection.accessCause ?? "unknown" : null);
  useEffect(() => {
    setAccessCause(connection.accessRefused ? connection.accessCause ?? "unknown" : null);
    return connection.onAccess((refused, cause) => setAccessCause(refused ? cause ?? "unknown" : null));
  }, [connection]);
  const noAccess = accessCause !== null;
  const wasHeld = useRef(false);
  useEffect(() => {
    // The server is back (durability.ts: confirmed ready after a hello; or it accepts the
    // page again): what was left without an answer is asked again, each as the SAME request.
    // Nothing is asked by itself while it holds.
    if (hold || noAccess) return void (wasHeld.current = true);
    if (!wasHeld.current) return;
    wasHeld.current = false;
    // After this commit: the surface draws what comes of it.
    queueMicrotask(() => again.current());
  }, [hold, noAccess]);

  // Diagnostics and timings arrive inside the surface's synchronous calls: collected in
  // refs and drawn on a timer, so the readout adds no renders to the path it measures.
  const stats = useRef<TimingStats | null>(null);
  stats.current ??= new TimingStats();
  const diagnostics = useRef<{ n: number; kind: string; diagnostic: Diagnostic; expected: boolean }[]>([]);
  const counter = useRef(0);
  const info = useRef<Info>({ status: "empty", nodes: 0, frames: 0, epoch: 0 });
  /** What the surface last said about whose source revision it runs under (for "Details"). */
  const space = useRef<SproutResultInfo>({ revisionSpace: "preview", sourceRevision: null });
  const [, setTick] = useState(0);
  useEffect(() => {
    const id = setInterval(() => {
      if (!dirty.current) return;
      dirty.current = false;
      setTick((n) => n + 1);
    }, 250);
    return () => clearInterval(id);
  }, []);
  const onDiagnostics = useCallback((found: readonly Diagnostic[], context: { kind: string }) => {
    for (const diagnostic of found) diagnostics.current.push({ n: ++counter.current, kind: context.kind, diagnostic, expected: expected(diagnostic, info.current.status) });
    if (diagnostics.current.length > MAX_LINES) diagnostics.current.splice(0, diagnostics.current.length - MAX_LINES);
    dirty.current = true;
  }, []);
  const onTiming = useCallback((timing: SproutTiming) => {
    stats.current!.add(timing);
    dirty.current = true;
  }, []);
  const onResult = useCallback((result: FrameResult, kind: SproutCallKind, resultInfo: SproutResultInfo) => {
    // Before the surface executes them: the effects of one result are one gesture.
    book.note(result.effects);
    // The session holds a second write back until the first is answered (one is out per
    // surface), and it may WITHDRAW such a held change: they never became requests, so no
    // receipt will ever speak of them. The result names them with the session's own reason
    // (`droppedOperations[].reason`), and the block says them by that reason and by nothing
    // else (no text is read, nothing is inferred from the call they come back in).
    // An entry that WAS handed to the bridge is still in flight: whether it was saved is
    // said only by its own request's answer, so it gets no line here. The others of one
    // result are one thing that happened: one notice (the first entry's click stands for them).
    // A change the BRIDGE held and withdrew is said by the bridge (its outcome "withdrawn",
    // below in onOutcome); when the session lists the same change here too, it is one
    // withdrawal and gets one line: by its operation id, whichever of the two says it first.
    const held = (result.droppedOperations ?? []).filter((dropped) => !madeAt.current.has(`w:${dropped.operationId}`) && firstWithdrawal(dropped.operationId));
    if (held.length > 0) {
      const gesture = book.of("write", held[0]!.operationId);
      for (const dropped of held) noticed(reduceNotice(noticeState.current, { kind: "write", result: "withdrawn", reason: dropped.reason, gesture, request: `w:${dropped.operationId}` }));
    }
    // Before the bridge is told: what it says in this call is about the surface as it is now.
    space.current = resultInfo;
    // With whose numbers the result's source revision is (the host's, or none): the bridge sends under the host's only.
    pane?.onResult(result, kind, resultInfo);
    info.current.status = result.status;
    if (result.frame) {
      info.current.nodes = result.frame.stats.nodes;
      info.current.frames++;
      info.current.epoch = result.frame.envelope.runtimeEpoch;
    }
    dirty.current = true;
  }, [pane, book, noticed, firstWithdrawal]);

  const rows = stats.current.rows().sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind));
  const sourceFrames = rows.filter((row) => SOURCE_KINDS.includes(row.kind)).reduce((sum, row) => sum + row.frames, 0);
  const how = message.delivery === "oneshot" ? "one-shot" : "streamed";
  // The source is still arriving: the frame says so until the server's end of the turn.
  const building = input.kind === "stream" && message.status === "running";
  const fromSaved = input.kind === "source" && message.delivery === "stream";
  // The tag beside "Details" is for what a reader should know about; an unfinished source's
  // own complaints while it streams are listed inside, not flagged.
  const codes = [...new Set(diagnostics.current.filter((entry) => !entry.expected).map((entry) => entry.diagnostic.code))];
  const kinds = [...unanswered.current.values()];
  // A server that takes no changes says more than "it does not accept this page" when both are so.
  const holdLine = blockHoldWords(hold ?? null, { before: kinds.filter((kind) => kind === "before").length, during: kinds.filter((kind) => kind === "during").length }) ?? (accessCause ? accessWords(accessCause).block : null);
  const actionUnconfirmed = notice?.action === "unconfirmed" || earlier?.action === "unconfirmed";
  /** A check is out: one at a time for the block. */
  const busy = check.write === "checking" || check.action === "checking" || check.init === "checking";
  const label = (
    <span className="chat-frame-label">
      <span>Interface generated by Sprout agent</span>
      {message.sourceRevision > 1 ? <span data-testid="block-version">version {message.sourceRevision}</span> : null}
      {building ? <span className="chat-building" data-testid="block-building" role="status">building interface…</span> : null}
    </span>
  );
  return (
    <div className="chat-block" data-testid="block" data-surface={identity.surfaceId} data-input={input.kind} data-status={info.current.status} data-building={building ? "" : undefined}>
      {/* Real input events inside this element are the gestures an action needs (hostAdapter.ts). */}
      <GrowBox animate={building} attach={pane ? pane.attach : undefined}>
        <SproutSurface
          engine={engine}
          surfaceId={identity.surfaceId}
          surfaceGeneration={identity.surfaceGeneration}
          catalog={RAFT_UI_CATALOG}
          components={RAFT_UI_RENDERERS}
          profile="portable/1"
          primitivesVersion={PRIMITIVES}
          compiler={COMPILER}
          source={input.kind === "source" ? input.source : undefined}
          // The HOST's revision of that source: the message's, as the feed took it with the
          // source. Passed unchanged; the surface sends under it and under nothing else. A
          // message without a published source has none: the surface is then a preview. (A
          // stream's runs carry their own: none while the answer is written, the message's
          // when the turn has ended; surfaceFeed.ts.)
          sourceRevision={input.kind === "source" && input.sourceRevision > 0 ? input.sourceRevision : undefined}
          stream={input.kind === "stream" ? input.stream : undefined}
          host={fullHost}
          label={label}
          maxHeight={MAX_BLOCK_HEIGHT}
          onDiagnostics={onDiagnostics}
          onTiming={onTiming}
          onResult={onResult}
          renderPreviewNote={() => "Still being written: nothing is saved or sent yet."}
          renderUncertain={({ retry }) => {
            // A write with no answer: not failed, not saved for sure. The surface keeps the change on show and offers to ask again (the same request).
            retryWrite.current = retry;
            return (
              <span className="chat-uncertain" data-testid="block-uncertain" data-check={check.write ?? undefined}>
                <span>Unconfirmed: the server has not confirmed your last change here. It may or may not be saved.</span>
                {/* What came of "Check again", when it did not settle it. */}
                {check.write ? <span data-testid="block-uncertain-check" role="status">{checkWords("write", check.write, check.writeCause)}</span> : null}
                {check.write === "cannot" ? null : <Button type="button" variant="outline" size="md" data-testid="block-uncertain-retry" disabled={!!hold || busy} onClick={() => press("write")}>Check again</Button>}
              </span>
            );
          }}
          renderProblems={problemsText}
        />
      </GrowBox>
      {/* Always there, so that a reader's screen reader is told when a line appears in it. */}
      <div className="chat-block-notice" data-testid="block-notice" role="status" aria-live="polite" data-shown={notice || earlier || holdLine || initOpen || initRefused !== null ? "" : undefined}>
        {notice || earlier || holdLine || initOpen || initRefused !== null ? (
          <>
            <AlertIcon width={14} height={14} />
            <span className="chat-block-notice-lines">
              {/* The server takes no changes: what that means for this interface. Not a refusal, and not dismissible: it goes with the hold. */}
              {holdLine ? <span data-testid="block-hold" data-hold={hold ? hold.kind : "no-access"} data-cause={hold ? undefined : accessCause ?? undefined}>{holdLine}</span> : null}
              {/* The interface's own initialisation has no answer: said, with the way to ask for the same request again. Not dismissible: it goes when it is answered. */}
              {initOpen ? <span data-testid="block-init">{INIT_UNCONFIRMED}</span> : null}
              {!initOpen && initRefused !== null ? <span data-testid="block-init-refused" data-code={initRefused}>{INIT_REFUSED}</span> : null}
              {initOpen && check.init ? <span data-testid="block-init-check" data-check={check.init}>{checkWords("init", check.init, check.initCause)}</span> : null}
              {initOpen && check.init !== "cannot" ? <Button type="button" variant="outline" size="md" className="chat-block-notice-retry" data-testid="block-init-retry" disabled={!!hold || busy} onClick={() => press("init")}>Check again</Button> : null}
              {notice ? <span data-testid="block-notice-text">{noticeText(notice)}</span> : null}
              {/* What came of "Check again", when it did not settle it. */}
              {actionUnconfirmed && check.action ? <span data-testid="block-action-check" data-check={check.action}>{checkWords("action", check.action, check.actionCause)}</span> : null}
              {actionUnconfirmed && check.action !== "cannot" ? <Button type="button" variant="outline" size="md" className="chat-block-notice-retry" data-testid="block-action-retry" disabled={!!hold || busy} onClick={() => press("action")}>Check again</Button> : null}
              {/* A late answer to an earlier click: said as that, never as the result of the last one. */}
              {earlier ? <span data-testid="block-notice-earlier">{earlierText(earlier)}</span> : null}
            </span>
            {notice || earlier ? <Button type="button" variant="ghost" size="icon-md" className="chat-block-notice-dismiss" aria-label="Dismiss this notice" title="Dismiss" data-testid="block-notice-dismiss" onClick={() => noticed(dismissNotice(noticeState.current))}><CloseIcon width={13} height={13} /></Button> : null}
          </>
        ) : null}
      </div>
      <div className="chat-block-foot">
      {/* Offered for a finished interface only (the server's rule for a target). Floated to the
          end of the "Details" line; before it in the document, so it is reached first. */}
      {onChange && canChange(message) ? (
        <Button type="button" variant="ghost" size="md" className="chat-change" data-testid="change-interface" onClick={() => onChange(message.id)}>
          <EditIcon width={13} height={13} />Change this interface
        </Button>
      ) : null}
      <details className="chat-details" data-testid="block-details" data-delivery={message.delivery} data-source-frames={sourceFrames} data-frames={info.current.frames} data-status={info.current.status} data-codes={codes.join(",")}>
        <summary>
          <ChevronIcon width={12} height={12} className="chat-details-chevron" />
          <span>Details</span>
          <Badge appearance="soft" variant="muted" data-testid="delivery-tag">{how}</Badge>
          {codes.length ? <Badge appearance="soft" variant="warning">{codes.length === 1 ? codes[0] : `${codes.length} diagnostics`}</Badge> : null}
        </summary>
        <div className="chat-details-body">
          <p>
            {message.delivery === "oneshot"
              ? "One-shot: the page waited for the whole answer, then gave the surface its complete source in one step (no preview frames)."
              : fromSaved
                ? "Streamed when it was written. This page drew it from the saved source in one step (a reload, or a viewer who joined later)."
                : "Streamed: the source was appended as the model wrote it; each piece that compiled drew a preview frame, and the server's end of the turn finished it."}
          </p>
          <dl>
            <div><dt>surface</dt><dd>{identity.scopeId} / {identity.surfaceId} · generation {identity.surfaceGeneration}</dd></div>
            <div><dt>drawn as</dt><dd data-testid="block-primitives">portable/1 · {PRIMITIVES}</dd></div>
            <div><dt>status</dt><dd>{info.current.status} · {info.current.nodes} nodes · runtime epoch {info.current.epoch}</dd></div>
            <div><dt>frames</dt><dd><b data-testid="source-frames">{sourceFrames}</b> while the source arrived · {info.current.frames} in all</dd></div>
            <div><dt>source</dt><dd>revision {message.sourceRevision || "none yet"} · answered by {message.provider} · <span data-testid="block-revision-space" data-space={space.current.revisionSpace} data-revision={space.current.sourceRevision ?? ""}>{space.current.revisionSpace === "authority" ? `the interface runs at the server's revision ${space.current.sourceRevision}` : "the interface is a preview: nothing is saved or sent"}</span></dd></div>
          </dl>
          {rows.length ? (
            <table>
              <thead>
                <tr><th>session call</th><th>calls</th><th>frames</th><th>p50 ms</th><th>p95 ms</th><th>max ms</th><th>commit p95 ms</th></tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.kind}><td>{row.kind}</td><td>{row.calls}</td><td>{row.frames}</td><td>{ms(row.p50)}</td><td>{ms(row.p95)}</td><td>{ms(row.max)}</td><td>{row.frames ? ms(row.commitP95) : "–"}</td></tr>
                ))}
              </tbody>
            </table>
          ) : null}
          <div className="chat-details-log" data-testid="block-diagnostics">
            <b>Diagnostics</b> {counter.current === 0 ? "none" : `(${counter.current})`}
            {diagnostics.current.map((entry) => (
              <div key={entry.n}><code>{entry.diagnostic.code}</code> [{entry.expected ? "while unfinished, " : ""}{entry.kind}, {entry.diagnostic.phase}{entry.diagnostic.line === undefined ? "" : `, line ${entry.diagnostic.line}`}] {entry.diagnostic.message}</div>
            ))}
          </div>
          {lines.current.length ? (
            <div className="chat-details-log" data-testid="block-writes">
              <b>Shared state and actions</b>
              {lines.current.map((line, index) => (
                // oxlint-disable-next-line react/no-array-index-key -- An append-only log.
                <div key={index}>{line}</div>
              ))}
            </div>
          ) : null}
        </div>
      </details>
      </div>
    </div>
  );
}
