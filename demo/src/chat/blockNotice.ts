/**
 * What a block says, on itself and in plain words, when something the person did in it
 * was refused or failed: a write of shared state that was not saved, an action that did
 * not reach the agent. Without it the only trace of "I pressed Submit, my text went away
 * and nothing was sent" was a code inside "Details".
 *
 * INPUT. One small event per request whose end is known (`Outcome`): which gesture it
 * belongs to, whether it was a write or an action, how it ended. Nothing here knows the
 * state bridge that produced it. This file also makes those events from what every bridge
 * of a SproutSurface has in common (so the bridge can be replaced without touching this):
 *   - `GestureBook.note(result.effects)`, from the surface's `onResult`: the effects of
 *     ONE session result are one gesture (a handler that writes and then calls the agent
 *     emits both in the result of its dispatch), and gestures are NUMBERED in the order
 *     they were made. That is the association, by the real request ids (`operationId`,
 *     `requestId`); no clock is involved, so outcomes of one click that arrive seconds
 *     apart are still one, and two clicks a moment apart are two;
 *   - `watchAdapters(adapters, ...)`: the host adapters `proposeState` / `emitAction` as
 *     they are, with the receipt each request is answered with read on its way to the
 *     surface (`outcomeOfWrite`, `outcomeOfAction`).
 * A request whose effect was never noted is its own gesture: its outcome is told by itself.
 *
 * RULES. Answers arrive in any order; what the block says follows the order the gestures
 * were MADE in, by their numbers.
 *   - the block's notice is about the LATEST gesture it has heard an outcome of. A refusal
 *     of it makes the notice; another refusal of the same gesture is added to it (one press,
 *     one sentence that covers both); a success of the same gesture does not clear it, it
 *     is told too ("your change was saved, but the agent was not told", "not saved; the
 *     agent was still told");
 *   - the first outcome of a NEWER gesture starts over: a success clears what was said, a
 *     refusal is the new notice;
 *   - a LATE outcome of an OLDER gesture never poses as the latest result and never clears
 *     it. A late success says nothing. A late refusal is worth a line, because something
 *     the person did was taken back and nothing else would say so (that silence is what
 *     this file is for): it is shown as what it is, a second line "An earlier ...", for
 *     the most recent such gesture only; an even older one is left to "Details". That line
 *     states each request's end by itself and claims nothing about the rest of that
 *     gesture. It goes like the notice: with the first outcome of a newer gesture;
 *   - both lines can be dismissed;
 *   - the sentences say what became of the person's input and whether the agent was told.
 *     Codes stay out of them (they are in "Details", as before).
 */
import type { SproutHostAdapters } from "@genui/renderer-react";
import type { ResultReceipt, StateReceipt } from "@genui/session";

/** How one request of the person ended. `code` is for "Details", never for a sentence. */
export type OutcomeResult =
  /** write: "saved" | "unsupported" (refused by the page, whole) | "denied" | "conflict" (someone else's write came first; this one's change is taken back). */
  | { kind: "write"; result: "saved" | "unsupported" | "denied" | "conflict"; code?: string }
  /**
   * The session WITHDREW a local change that was never handed to the host (it was held
   * behind another one): it will not be sent, and no receipt will ever speak of it.
   * `reason`: the session's own, enumerated word for why (FrameResult.droppedOperations:
   * "source-switched" | "concurrent-state" | "conflict" | "denied"); anything else, or
   * none, is said neutrally. It is why the LOCAL change went, not a verdict of the server.
   */
  | { kind: "write"; result: "withdrawn"; reason?: string | undefined; code?: undefined }
  /** action: "sent" (accepted for the agent) | "not-sent" (it never left the page) | "conflict" (the state it stood on changed first) | "denied" (the server refused it). */
  | { kind: "action"; result: "sent" | "not-sent" | "conflict" | "denied"; code?: string };
export type Outcome = OutcomeResult & {
  /** The gesture (one dispatch of the surface) the request came from: its number in the
   *  order the gestures were made. Equal means the same gesture, greater means a later one. */
  gesture: number;
  /** The request itself ("w:<operationId>" / "a:<requestId>"), when the adapters' watcher made the outcome. */
  request?: string;
};

/**
 * "replaced": the server refused it because the interface has a NEWER source than the one
 * the request was made in (STALE_EVENT) and the page saw that version arrive while the
 * request was out. "cannot-save" / "cannot-send": the server takes nothing for this
 * interface as the page asked (UNSUPPORTED_CAPABILITY: it has no published source; or a
 * STALE_EVENT that no new version explains, code STALE_EVENT_NOT_REPLACED: see ChatBlock).
 * "preview": the interface is still being written; the page did not send the request.
 */
type WriteWhy = "unsupported" | "conflict" | "limit" | "refused" | "replaced" | "cannot-save" | "preview" | "behind-refused" | "withdrawn";
/** A withdrawn change, by the session's reason. Unknown or missing: "withdrawn" (neutral; never "replaced"). */
const WITHDRAWN: Record<string, WriteWhy> = { "source-switched": "replaced", "concurrent-state": "conflict", conflict: "conflict", denied: "behind-refused" };
type ActionWhy = "gesture" | "write-not-saved" | "conflict" | "limit" | "refused" | "replaced" | "cannot-send" | "preview";
const CANNOT = new Set(["UNSUPPORTED_CAPABILITY", "STALE_EVENT_NOT_REPLACED"]);
export interface BlockNotice {
  gesture: number;
  /** Why the change was not saved; null: no write of this gesture was refused. */
  write: WriteWhy | null;
  /** Why the agent was not told; null: no action of this gesture was refused. */
  action: ActionWhy | null;
  /** A write of the same gesture WAS saved (with a refused action). */
  saved: boolean;
  /** An action of the same gesture DID reach the agent (with a refused write). */
  told: boolean;
}
/** What was refused of an OLDER gesture, heard of late. No more is known or claimed of that gesture. */
export interface EarlierNotice {
  gesture: number;
  write: WriteWhy | null;
  action: ActionWhy | null;
}
export interface NoticeState {
  /** The latest gesture an outcome was heard of (0: none yet). */
  latest: number;
  /** About `latest`, when something of it was refused. */
  notice: BlockNotice | null;
  /** What has worked of `latest` so far (a refusal of it that follows is told with it). */
  worked: { write: boolean; action: boolean };
  /** A late refusal of a gesture before `latest`. */
  earlier: EarlierNotice | null;
}
const NOTHING_WORKED = { write: false, action: false };
export const NO_NOTICE: NoticeState = { latest: 0, notice: null, worked: NOTHING_WORKED, earlier: null };

const writeWhy = (outcome: Outcome): WriteWhy =>
  outcome.result === "withdrawn" ? (typeof outcome.reason === "string" && Object.hasOwn(WITHDRAWN, outcome.reason) ? WITHDRAWN[outcome.reason]! : "withdrawn")
    : outcome.result === "unsupported" ? "unsupported"
    : outcome.result === "conflict" ? "conflict"
      : outcome.code === "LIMIT_EXCEEDED" ? "limit"
        : outcome.code === "STALE_EVENT" ? "replaced"
          : outcome.code !== undefined && CANNOT.has(outcome.code) ? "cannot-save"
            : outcome.code === "PREVIEW_NOT_FINISHED" ? "preview" : "refused";
const actionWhy = (outcome: Outcome): ActionWhy =>
  outcome.result === "conflict" ? "conflict"
    : outcome.code === "PREVIEW_NOT_FINISHED" ? "preview"
      : outcome.code === "STALE_EVENT" ? "replaced"
        : outcome.code !== undefined && CANNOT.has(outcome.code) ? "cannot-send"
          : outcome.result === "not-sent" ? (outcome.code === "WRITE_NOT_SAVED" ? "write-not-saved" : "gesture")
            : outcome.code === "LIMIT_EXCEEDED" ? "limit" : "refused";

export function reduceNotice(state: NoticeState, outcome: Outcome): NoticeState {
  const worked = outcome.result === "saved" || outcome.result === "sent";

  // An OLDER gesture, answered late: it is not the latest result and does not touch it.
  if (outcome.gesture < state.latest) {
    if (worked) return state;
    const held = state.earlier;
    // Only the most recent of the older gestures has a line; what is older still is in "Details".
    if (held !== null && outcome.gesture < held.gesture) return state;
    const base: EarlierNotice = held !== null && held.gesture === outcome.gesture ? held : { gesture: outcome.gesture, write: null, action: null };
    if (outcome.kind === "write") return base.write !== null ? state : { ...state, earlier: { ...base, write: writeWhy(outcome) } };
    return base.action !== null ? state : { ...state, earlier: { ...base, action: actionWhy(outcome) } };
  }

  // A NEWER gesture's first outcome: what was said of the ones before it is over.
  const fresh = outcome.gesture > state.latest;
  const held = fresh ? null : state.notice;
  const before = fresh ? NOTHING_WORKED : state.worked;
  if (worked) {
    const flag = outcome.kind === "write" ? "write" : "action";
    const now = before[flag] ? before : { ...before, [flag]: true };
    // The other half of the gesture that was refused: said with it.
    const notice = held === null ? null : outcome.kind === "write" ? (held.saved || held.write !== null ? held : { ...held, saved: true }) : held.told || held.action !== null ? held : { ...held, told: true };
    if (!fresh && notice === state.notice && now === state.worked) return state;
    return { latest: outcome.gesture, notice, worked: now, earlier: fresh ? null : state.earlier };
  }
  const base: BlockNotice = held ?? { gesture: outcome.gesture, write: null, action: null, saved: before.write, told: before.action };
  if (outcome.kind === "write" ? base.write !== null : base.action !== null) return state;
  const notice: BlockNotice = outcome.kind === "write" ? { ...base, write: writeWhy(outcome), saved: false } : { ...base, action: actionWhy(outcome), told: false };
  return { latest: outcome.gesture, notice, worked: before, earlier: fresh ? null : state.earlier };
}

/** Both lines go. What the block has heard of (`latest`) stays: a late answer is still late. */
export const dismissNotice = (state: NoticeState): NoticeState => (state.notice === null && state.earlier === null ? state : { ...state, notice: null, earlier: null });

const WRITE: Record<WriteWhy, string> = {
  unsupported: "this interface tried something this page does not support",
  conflict: "someone else changed this first, and the interface now shows what they saved",
  limit: "the server is at a limit and takes no more changes for now",
  refused: "the server refused it",
  // These two are whole sentences of their own (WRITE_WHOLE below); here for the "earlier" line.
  replaced: "this interface was replaced by a newer version first",
  "cannot-save": "this interface could not save changes then",
  preview: "this interface is still being written, and nothing is saved or sent until it is finished",
  "behind-refused": "the change before it was refused, so this one was never sent",
  withdrawn: "it was withdrawn",
};
/** The neutral sentence for a withdrawn change whose reason this page does not know. Whole, with nothing added. */
export const WITHDRAWN_NEUTRAL = "Your change here was withdrawn; it was not saved.";
/** Said whole, not as "... was not saved: <why>". */
const WRITE_WHOLE: Partial<Record<WriteWhy, string>> = {
  replaced: "This interface was replaced by a newer version while you were using it. What you just did was not saved; try again in the new version.",
  "cannot-save": "This interface cannot save changes right now. What you entered was put back to what is saved.",
};
const ACTION: Record<ActionWhy, string> = {
  gesture: "the page could not tie the request to your click. Try it once more",
  "write-not-saved": "the change it came with was not saved",
  conflict: "what it was based on changed first. Look at the interface as it is now and try again",
  limit: "the server is at a limit. Try again later",
  refused: "the server refused it",
  replaced: "this interface was replaced by a newer version while you were using it. Try again in the new version",
  "cannot-send": "this interface cannot send requests right now",
  preview: "this interface is still being written, and nothing is saved or sent until it is finished",
};

/** One or two sentences: what became of what the person did, and whether the agent was told. */
export function noticeText(notice: BlockNotice): string {
  if (notice.write !== null) {
    if (notice.write === "withdrawn" && notice.action === null && !notice.told) return WITHDRAWN_NEUTRAL;
    const agent = notice.told ? "The agent was still told about the click." : "Nothing was sent to the agent.";
    const whole = WRITE_WHOLE[notice.write];
    if (whole) return `${whole} ${agent}`;
    const what = notice.action !== null || notice.told ? "That click" : "That change";
    const put = notice.write === "conflict" ? "" : " What you entered was put back to what is saved.";
    return `${what} was not saved: ${WRITE[notice.write]}.${put} ${notice.told ? "The agent was still told about the click." : "Nothing was sent to the agent."}`;
  }
  if (notice.action === null) return "";
  const why = ACTION[notice.action];
  return notice.saved ? `Your change was saved, but the agent was not told: ${why}.` : `Nothing was sent to the agent: ${why}. What is saved in this interface was not changed.`;
}

/** The line for an older gesture's late refusal: each request's end by itself, said as an earlier one's. */
export function earlierText(earlier: EarlierNotice): string {
  if (earlier.write !== null) return `An earlier change was not saved: ${WRITE[earlier.write]}.${earlier.action !== null ? " Its request to the agent was not sent either." : ""}`;
  return earlier.action === null ? "" : `An earlier request was not sent to the agent: ${ACTION[earlier.action]}.`;
}

// ---- outcomes from what every bridge has: a result's effects, and the receipts ---------------

const MAX_NOTED = 256;
type NotedEffect = { type: string; operationId?: string; requestId?: string };

/**
 * Which gesture a request belongs to, and the gestures' order: the effects of one session
 * result are one gesture, numbered 1, 2, 3... as they are made. A request keeps the
 * gesture it was FIRST given: an effect that comes again under the same id (the session
 * re-emits a write it retries) is the same request of the same gesture, not a new one.
 */
export class GestureBook {
  private count = 0;
  private readonly byRequest = new Map<string, number>();

  private give(requests: readonly string[]): void {
    const unknown = requests.filter((request) => !this.byRequest.has(request));
    if (unknown.length === 0) return;
    const gesture = ++this.count;
    for (const request of unknown) this.byRequest.set(request, gesture);
    // Old requests are answered long since; the book stays small.
    for (const request of this.byRequest.keys()) {
      if (this.byRequest.size <= MAX_NOTED) break;
      this.byRequest.delete(request);
    }
  }
  /** Call with every result of the surface (`onResult`), before its effects are executed. */
  note(effects: readonly NotedEffect[] | undefined): void {
    this.give((effects ?? []).flatMap((effect) => (effect.type === "proposeState" && effect.operationId !== undefined ? [`w:${effect.operationId}`] : effect.type === "emitAction" && effect.requestId !== undefined ? [`a:${effect.requestId}`] : [])));
  }
  /** The gesture of a write (`operationId`) or an action (`requestId`). One that was never
   *  noted is a gesture of its own, made now (and the same one when asked again). */
  of(kind: "write" | "action", id: string): number {
    const request = `${kind === "write" ? "w" : "a"}:${id}`;
    this.give([request]);
    return this.byRequest.get(request)!;
  }
}

/** How a write ended, from its receipt. null: not an end (no answer yet, or a snapshot). */
/**
 * `keys`: how many keys the write's effect had. UNSUPPORTED_CAPABILITY is two different
 * refusals under one code: of an effect with several keys it is THIS PAGE's (it saves one
 * key per write and refuses such an effect whole: "unsupported"); of a one-key write it is
 * the server's (the surface has no published source: it "cannot save").
 */
export function outcomeOfWrite(receipt: StateReceipt, keys = 1): OutcomeResult | null {
  if (receipt.type === "accepted") return { kind: "write", result: "saved" };
  if (receipt.type === "conflict") return { kind: "write", result: "conflict" };
  if (receipt.type === "denied") return { kind: "write", result: receipt.code === "UNSUPPORTED_CAPABILITY" && keys !== 1 ? "unsupported" : "denied", code: receipt.code };
  return null;
}

/**
 * How an action ended, from its receipt. A ResultReceipt's `status` is the host's own
 * words, so this reads only what it is sure of: the bridge's words for a refusal ("not
 * sent: ...", "conflict: ...", "denied: CODE"), and for an accepted action its words
 * ("queued ...", "duplicate ...") or the committed state revision an accepted action
 * carries. Anything else is null: nothing is said rather than something that may be wrong.
 */
export function outcomeOfAction(receipt: ResultReceipt): OutcomeResult | null {
  const status = receipt.status.trim();
  const code = /^[a-z ]+:\s*([A-Z][A-Z0-9_]+)\s*$/.exec(status)?.[1];
  if (/^not sent\b/i.test(status)) return { kind: "action", result: "not-sent", ...(code ? { code } : /not saved/i.test(status) ? { code: "WRITE_NOT_SAVED" } : {}) };
  if (/^conflict\b/i.test(status)) return { kind: "action", result: "conflict" };
  if (/^denied\b/i.test(status)) return { kind: "action", result: "denied", ...(code ? { code } : {}) };
  if (/^(queued|duplicate)\b/i.test(status) || receipt.committedStateRevision !== undefined) return { kind: "action", result: "sent" };
  return null;
}

type Watched = Pick<SproutHostAdapters, "proposeState" | "emitAction">;
/**
 * The same adapters, with every receipt of a person's write or action also told to `tell`
 * (after the surface has it). The create-if-absent initialisation is not something the
 * person did and is passed through untouched.
 */
export function watchAdapters<T extends Watched>(adapters: T, book: GestureBook, tell: (outcome: Outcome) => void, waiting?: { started(request: string): void; answered(request: string): void }): T {
  const out: T = { ...adapters };
  const propose = adapters.proposeState;
  if (propose) {
    out.proposeState = (effect, reply) => {
      if (effect.type !== "proposeState") return propose(effect, reply);
      // Whose request this is, is settled NOW, when its handling starts: a reply may come
      // back synchronously and re-enter the surface, and the book may be written meanwhile.
      const gesture = book.of("write", effect.operationId);
      // From here until its receipt the write is unanswered (`waiting`: for a server that takes no changes, durability.ts).
      waiting?.started(`w:${effect.operationId}`);
      propose(effect, (receipt) => {
        const outcome = outcomeOfWrite(receipt, effect.operations?.length ?? 1);
        if (outcome) waiting?.answered(`w:${effect.operationId}`);
        reply(receipt);
        if (outcome) tell({ ...outcome, gesture, request: `w:${effect.operationId}` });
      });
    };
  }
  const emit = adapters.emitAction;
  if (emit) {
    out.emitAction = (effect, reply) => {
      const gesture = book.of("action", effect.requestId);
      waiting?.started(`a:${effect.requestId}`);
      emit(effect, (receipt) => {
        waiting?.answered(`a:${effect.requestId}`);
        reply(receipt);
        const outcome = outcomeOfAction(receipt);
        if (outcome) tell({ ...outcome, gesture, request: `a:${effect.requestId}` });
      });
    };
  }
  return out;
}
