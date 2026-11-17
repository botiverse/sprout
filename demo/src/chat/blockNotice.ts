/**
 * What a block says, on itself and in plain words, when something the person did in it
 * was refused or failed: a write of shared state that was not saved, an action that did
 * not reach the agent. Without it the only trace of "I pressed Submit, my text went away
 * and nothing was sent" was a code inside "Details".
 *
 * INPUT. One small event per request whose end is known (`Outcome`): which gesture it
 * belongs to, whether it was a write or an action, how it ended. They come from two
 * structured sources and from no text:
 *   - the state bridge's own account of each request (`onInteractionOutcome`: a result and
 *     a code), turned into an Outcome by `outcomeOfEvent`;
 *   - the session's list of local changes it withdrew before they were ever handed to the
 *     bridge (`FrameResult.droppedOperations`, each with its enumerated reason);
 *   - the bridge's own withdrawals of changes it held and never handed to the transport
 *     (its outcome "withdrawn", with the SAME enumerated reasons). The two lists are of
 *     different changes (held by the session / held by the bridge) and are said by ONE
 *     mapping of the reason to a sentence (`withdrawnWhy`).
 * Which requests are one gesture is read from the surface's results
 * (`GestureBook.note(result.effects)`): the effects of ONE session result are one gesture
 * (a handler that writes and then calls the agent emits both in the result of its
 * dispatch), and gestures are NUMBERED in the order they were made. No clock is involved.
 * A request whose effect was never noted is its own gesture.
 * `trackAdapters` watches only which requests are unanswered (for a server that takes no
 * changes, durability.ts); it classifies nothing.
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
import { isDropReason } from "@genui/session";
import { LOCAL_DROP_REASONS, isSuspensionCause } from "@sprout-ui/state-action";
import type { LocalDropReason } from "@sprout-ui/state-action";
import { accessWords } from "../access";
import type { AccessCause } from "../serverClient";

/** How one request of the person ended. `code` is for "Details", never for a sentence. */
export type OutcomeResult =
  /** write: "saved" | "denied" | "conflict" (the saved state moved on first; this one's change is taken back). */
  | { kind: "write"; result: "saved" | "denied" | "conflict"; code?: string }
  /**
   * A local change that was never sent was WITHDRAWN, by the session (it held it behind
   * another one and never handed it to the host) or by the bridge (it held it and never
   * handed it to the transport): it will not be sent. `reason`: the enumerated word of
   * whoever withdrew it (FrameResult.droppedOperations[].reason; the bridge's
   * `LocalDropReason`: "source-switched" | "concurrent-state" | "conflict" | "denied");
   * anything else, or none, is said neutrally. It is why the LOCAL change went, not a
   * verdict of the server on it.
   */
  | { kind: "write"; result: "withdrawn"; reason?: string | undefined; code?: undefined }
  /** action: "sent" (accepted for the agent) | "not-sent" (it never left the page) | "conflict" (the state it stood on changed first) | "denied" (the server refused it). */
  | { kind: "action"; result: "sent" | "not-sent" | "conflict" | "denied"; code?: string }
  /** The action was handed to the transport and no answer came: it may or may not have reached the agent. */
  | { kind: "action"; result: "uncertain"; code?: string };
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
type WriteWhy = "conflict" | "limit" | "refused" | "replaced" | "cannot-save" | "preview" | "unbound" | "behind-refused" | "withdrawn" | NotSentWhy;
/**
 * A withdrawn change, by its reason: the reasons of whoever can withdraw one. The bridge's
 * list (`LOCAL_DROP_REASONS`) is the wider one and is the one switched over; the session's
 * (`isDropReason`) are among them. (`source-unbound` is decided by the bridge; the session
 * hands it on as given. The mapping does not depend on whether the session's own guard
 * names it.)
 *   - "source-switched": the interface got a NEWER VERSION (a new revision of the host's);
 *   - "source-unbound": the interface lost its published source (it is being written
 *     again, or is a preview): it cannot save right now. Nothing replaced it;
 *   - "concurrent-state" / "conflict": the saved state moved on first;
 *   - "denied": the change before it was refused.
 * What is none of them (an "unspecified", a word of a later version, nothing at all) is
 * "withdrawn": neutral. WHICH it is comes from the reason alone: the page does not look at
 * its own surface to guess. The switch is over the whole type: a new reason does not
 * compile until it has a sentence here.
 */
const isLocalDropReason = (value: unknown): value is LocalDropReason => isDropReason(value) || (typeof value === "string" && (LOCAL_DROP_REASONS as readonly string[]).includes(value));
function withdrawnWhy(reason: unknown): WriteWhy {
  if (!isLocalDropReason(reason)) return "withdrawn";
  switch (reason) {
    case "source-switched": return "replaced";
    case "source-unbound": return "unbound";
    case "concurrent-state": return "conflict";
    case "conflict": return "conflict";
    case "denied": return "behind-refused";
    default: {
      const unknown: never = reason;
      void unknown;
      return "withdrawn";
    }
  }
}
/** Not sent because the server did not accept the page, by the cause: wrong/missing token, no permission, the host's origin rule, not known. */
type NotSentWhy = "no-access" | "no-permission" | "host-policy" | "not-now";
type ActionWhy = "gesture" | "write-not-saved" | "conflict" | "limit" | "refused" | "replaced" | "cannot-send" | "preview" | "unconfirmed" | NotSentWhy;
/**
 * Not sent because the server does not accept this page's access token. The bridge's code
 * for what it refuses locally while it is suspended is FORBIDDEN, which is also a code of
 * the server's own denials. `outcomeOfEvent` gives the outcome this code when the request
 * never left the page: the bridge says it refused it before the transport (`local`), or,
 * by the pane's own record, it was never put on the wire. A FORBIDDEN for a request that
 * WAS sent is the server's refusal and keeps its code, whatever the page's access is by then.
 */
export const ACCESS_REFUSED_CODE = "ACCESS_REFUSED";
/**
 * ...and the same for the other causes the page can be refused for (serverClient.ts,
 * AccessCause): each has its own sentence (access.ts). Only "authentication" speaks of
 * the access token. No cause known (the bridge refused it locally and the page was not
 * refused by the server at that moment): the neutral one.
 */
const NOT_SENT_CODES: Record<AccessCause, string> = { authentication: ACCESS_REFUSED_CODE, authorization: "NOT_SENT_NO_PERMISSION", "host-policy": "NOT_SENT_HOST_POLICY", unknown: "NOT_SENT" };
export const notSentCode = (cause: AccessCause | null | undefined): string => NOT_SENT_CODES[cause ?? "unknown"];
const NOT_SENT_WHY: Record<string, NotSentWhy> = { [NOT_SENT_CODES.authentication]: "no-access", [NOT_SENT_CODES.authorization]: "no-permission", [NOT_SENT_CODES["host-policy"]]: "host-policy", [NOT_SENT_CODES.unknown]: "not-now" };
const notSentWhy = (code: string | undefined): NotSentWhy | null => (code !== undefined && Object.hasOwn(NOT_SENT_WHY, code) ? NOT_SENT_WHY[code]! : null);
const CAUSE_OF: Record<NotSentWhy, AccessCause> = { "no-access": "authentication", "no-permission": "authorization", "host-policy": "host-policy", "not-now": "unknown" };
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

/** The bridge lost its binding to a published source (the surface became a preview): said as "still being written". */
const UNBOUND = new Set(["PREVIEW_NOT_FINISHED", "SOURCE_UNBOUND"]);
const writeWhy = (outcome: Outcome): WriteWhy =>
  outcome.result === "withdrawn" ? withdrawnWhy(outcome.reason)
    : outcome.result === "conflict" ? "conflict"
      : notSentWhy(outcome.code) ?? (outcome.code === "LIMIT_EXCEEDED" ? "limit"
        : outcome.code === "STALE_EVENT" ? "replaced"
          : outcome.code !== undefined && CANNOT.has(outcome.code) ? "cannot-save"
            : outcome.code !== undefined && UNBOUND.has(outcome.code) ? "preview" : "refused");
const actionWhy = (outcome: Outcome): ActionWhy =>
  outcome.result === "uncertain" ? "unconfirmed"
    : outcome.result === "conflict" ? "conflict"
    : notSentWhy(outcome.code) ?? (outcome.code !== undefined && UNBOUND.has(outcome.code) ? "preview"
      // SOURCE_SWITCHED: the bridge did not send it because the interface got a newer version (said at the switch).
      // STALE_EVENT: the server refused it for the same reason.
      : outcome.code === "STALE_EVENT" || outcome.code === "SOURCE_SWITCHED" ? "replaced"
        : outcome.code !== undefined && CANNOT.has(outcome.code) ? "cannot-send"
          : outcome.result === "not-sent" ? (outcome.code === "WRITE_NOT_SAVED" ? "write-not-saved" : "gesture")
            : outcome.code === "LIMIT_EXCEEDED" ? "limit" : "refused");

export function reduceNotice(state: NoticeState, outcome: Outcome): NoticeState {
  const worked = outcome.result === "saved" || outcome.result === "sent";
  // An action that was unconfirmed and is now answered (asked again under the same id): what
  // was said of it is replaced by the answer, in whichever line it stands.
  if (outcome.kind === "action" && outcome.result !== "uncertain") {
    if (state.notice?.gesture === outcome.gesture && state.notice.action === "unconfirmed") {
      const rest = { ...state.notice, action: null };
      return reduceNotice({ ...state, notice: rest.write === null ? null : rest }, outcome);
    }
    if (state.earlier?.gesture === outcome.gesture && state.earlier.action === "unconfirmed") {
      const rest = { ...state.earlier, action: null };
      return reduceNotice({ ...state, earlier: rest.write === null ? null : rest }, outcome);
    }
  }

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
  // WHO updated it is not known here and is not said: a conflict receipt, and a withdrawal for
  // "concurrent-state", prove only that the saved state moved on before this change. It may
  // have been another person, the agent, or this person's own earlier change answered late.
  // (No receipt or event of the bridge carries the actor of that update.)
  conflict: "the saved state was updated first, and the interface now shows what is saved",
  limit: "the server is at a limit and takes no more changes for now",
  refused: "the server refused it",
  // These two are whole sentences of their own (WRITE_WHOLE below); here for the "earlier" line.
  replaced: "this interface was replaced by a newer version first",
  "cannot-save": "this interface could not save changes then",
  preview: "this interface is still being written, and nothing is saved or sent until it is finished",
  "behind-refused": "the change before it was refused, so this one was never sent",
  withdrawn: "it was withdrawn",
  // A whole sentence of its own (WRITE_WHOLE below); here for the "earlier" line.
  unbound: "this interface could not save then, and the change was not sent",
  ...(Object.fromEntries(Object.entries(CAUSE_OF).map(([why, cause]) => [why, accessWords(cause).write])) as Record<NotSentWhy, string>),
};
/** The neutral sentence for a withdrawn change whose reason this page does not know. Whole, with nothing added. */
export const WITHDRAWN_NEUTRAL = "Your change here was withdrawn; it was not saved.";
/** Said whole, not as "... was not saved: <why>". */
const WRITE_WHOLE: Partial<Record<WriteWhy, string>> = {
  replaced: "This interface was replaced by a newer version while you were using it. What you just did was not saved; try again in the new version.",
  "cannot-save": "This interface cannot save changes right now. What you entered was put back to what is saved.",
  // Nothing replaced the interface, and nothing was kept of the change anywhere: only that it was not sent.
  unbound: "This interface can't save right now; this change was not sent.",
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
  unconfirmed: "",
  ...(Object.fromEntries(Object.entries(CAUSE_OF).map(([why, cause]) => [why, accessWords(cause).action])) as Record<NotSentWhy, string>),
};
/** An action that was handed over and got no answer. Whole; it is not "not sent". */
export const ACTION_UNCONFIRMED = "Unconfirmed: the server has not confirmed that your request reached the agent. It may or may not have. Check again before asking a second time.";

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
  if (notice.action === "unconfirmed") return ACTION_UNCONFIRMED;
  const why = ACTION[notice.action];
  return notice.saved ? `Your change was saved, but the agent was not told: ${why}.` : `Nothing was sent to the agent: ${why}. What is saved in this interface was not changed.`;
}

/** The line for an older gesture's late refusal: each request's end by itself, said as an earlier one's. */
export function earlierText(earlier: EarlierNotice): string {
  if (earlier.write !== null) return `An earlier change was not saved: ${WRITE[earlier.write]}.${earlier.action !== null ? " Its request to the agent was not sent either." : ""}`;
  if (earlier.action === "unconfirmed") return "An earlier request to the agent is still unconfirmed.";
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

/** What the state bridge says of one request (its `onInteractionOutcome`): a result and a code, no words. */
export interface BridgeOutcomeEvent {
  kind: "write" | "action";
  operationId?: string;
  requestId?: string;
  result: string;
  code?: string;
  /** Of a "withdrawn" write: the bridge's enumerated reason. */
  reason?: string;
  /** The bridge refused it itself, before its transport was ever called. (It says nothing of the wire for a request that was handed over.) */
  local?: boolean;
  /**
   * Of a refusal the bridge made itself while it was suspended: WHY it was suspended, as it
   * stood at that decision and frozen on the event then (the bridge's `SuspensionCause`).
   * A request that was sent and refused by the server has none.
   */
  suspensionCause?: string;
}
/** What the HOST knows about a request and its pane, beside the bridge's account. */
export interface OutcomeFacts {
  /** The pane's own record: this request was put on the wire (hostAdapter.ts, wasSent). Unknown: taken as sent. */
  sent?: boolean;
}
/**
 * The bridge's account of a request as this file's Outcome. null: nothing to say on the
 * block's line (a WRITE without an answer is said by the surface itself, in its own
 * "unconfirmed" note with the way to ask again; an unknown result is not guessed at).
 */
export function outcomeOfEvent(event: BridgeOutcomeEvent, book: GestureBook, facts: OutcomeFacts = {}): Outcome | null {
  // FORBIDDEN for a request that never left the page (refused in the bridge before the
  // transport, or never put on the wire by the transport): "not sent, no access". For one
  // that was sent it is the server's own refusal and stays that.
  // WHY is the cause the BRIDGE froze on the event when it refused it (the token only for
  // "authentication"; none on the event: neutral). It is never inferred from the refusal.
  const cause = isSuspensionCause(event.suspensionCause) ? event.suspensionCause : null;
  const code = event.code === "FORBIDDEN" && (event.local === true || facts.sent === false) ? { code: notSentCode(cause) } : event.code ? { code: event.code } : {};
  if (event.kind === "write") {
    const id = event.operationId ?? "";
    const at = { gesture: book.of("write", id), request: `w:${id}` };
    if (event.result === "saved") return { kind: "write", result: "saved", ...at };
    if (event.result === "conflict") return { kind: "write", result: "conflict", ...at };
    // "unsupported" is the bridge's word for a denial with the code UNSUPPORTED_CAPABILITY: said by its code.
    if (event.result === "denied" || event.result === "unsupported") return { kind: "write", result: "denied", ...code, ...at };
    // The bridge held it and withdrew it before it was ever sent: said by its reason, as the session's withdrawals are.
    if (event.result === "withdrawn") return { kind: "write", result: "withdrawn", reason: event.reason, ...at };
    return null;
  }
  const id = event.requestId ?? "";
  const at = { gesture: book.of("action", id), request: `a:${id}` };
  if (event.result === "sent") return { kind: "action", result: "sent", ...at };
  if (event.result === "conflict") return { kind: "action", result: "conflict", ...at };
  // An unanswered request is unanswered whatever its code: it is not "not sent".
  if (event.result === "uncertain") return { kind: "action", result: "uncertain", ...(event.code ? { code: event.code } : {}), ...at };
  if (event.result === "not-sent" || event.result === "denied") return { kind: "action", result: event.result, ...code, ...at };
  return null;
}

// ---- "Check again" ---------------------------------------------------------------------------

/**
 * What came of asking again for a request that has no answer (the same request, under its
 * id; nothing else is ever sent for it). Each is the bridge's own word, a code, never text:
 *   - "checking": it is being asked;
 *   - "still": it was asked and there is still no answer (STATE_UNCERTAIN / RESULT_UNCONFIRMED);
 *   - "no-access": it was not asked, because the server does not accept this page (FORBIDDEN);
 *   - "stopped": the page did not ask BY ITSELF any more, its bounds for that are used up
 *     (RETRY_BUDGET_EXHAUSTED). The person can: "Check again" opens them for this request;
 *   - "cannot": the bridge no longer holds the request as unanswered (STALE_RECEIPT):
 *     this page has no way to ask for it.
 * In none of them is the request refused, failed or lost: it is still not known.
 */
export type CheckResult = "checking" | "still" | "no-access" | "stopped" | "cannot";
export const CHECKING = "Checking with the server…";
export const CHECK_STILL = "Checked again: still unconfirmed. The server gave no answer for it.";
/** For the cause "authentication"; the others: access.ts. */
export const CHECK_NO_ACCESS = accessWords("authentication").check;
export const CHECK_STOPPED = "Still unconfirmed. This page has stopped checking it by itself. Check again to ask the server once more for this same request.";
export const CHECK_CANNOT_WRITE = "Still unconfirmed. This page can no longer check this request; reload the page to see what the server kept.";
export const CHECK_CANNOT_ACTION = `${CHECK_CANNOT_WRITE} If the agent received your request, its reply appears in the conversation.`;
/** `cause`: for "no-access", why the server did not accept the page when the check was declined (none known: neutral). */
export function checkWords(kind: "write" | "action" | "init", result: CheckResult, cause?: AccessCause | null): string {
  if (result === "checking") return CHECKING;
  if (result === "still") return CHECK_STILL;
  if (result === "no-access") return accessWords(cause).check;
  if (result === "stopped") return CHECK_STOPPED;
  return kind === "action" ? CHECK_CANNOT_ACTION : CHECK_CANNOT_WRITE;
}
/**
 * The interface's INITIALISATION (the request that creates its saved state if there is
 * none, made by the interface itself when it starts) has no answer. Not the person's
 * doing, and not a failure: it is not known whether the server has the starting state.
 * Until it is, the bridge holds every change made in the interface back (none is sent on
 * a state that is not confirmed), so the line says that too: nothing waits in silence.
 * It claims nothing as saved.
 */
/**
 * ...and then the server REFUSED that request (for instance: the interface got a newer
 * version meanwhile, and the request was of the old one). Said because the line above
 * just went: it must not look as if the starting state had been confirmed. What follows
 * from it is only what is known: nothing was saved by that request, and the bridge no
 * longer holds changes back for it.
 */
export const INIT_REFUSED = "The server refused the request for this interface's starting state, so nothing was saved by it. What you change here is no longer held back.";
export const INIT_UNCONFIRMED = "Unconfirmed: the server has not confirmed this interface's starting state. What you change here is not sent or saved until it has. Check again to ask the server for it.";
/** The bridge's code on an "uncertain" receipt, event or declined retry, as a check's result. Unknown or none: asked, still no answer. */
export function checkResultOf(code: string | undefined): Exclude<CheckResult, "checking"> {
  return code === "FORBIDDEN" ? "no-access" : code === "RETRY_BUDGET_EXHAUSTED" ? "stopped" : code === "STALE_RECEIPT" ? "cannot" : "still";
}
/** The line under an interface while the server does not accept this page's access token ("authentication"); the other causes: access.ts. */
export const BLOCK_NO_ACCESS = accessWords("authentication").block;

type Tracked = Pick<SproutHostAdapters, "proposeState" | "emitAction">;
export interface Waiting {
  started(request: string): void;
  answered(request: string): void;
  /**
   * A request is (still) without an answer. `code`: the bridge's, when its receipt has one
   * (FORBIDDEN, RETRY_BUDGET_EXHAUSTED: it did not ask). `cause`: with FORBIDDEN, why the
   * bridge was suspended at that decision, frozen on the receipt (absent on a receipt that
   * has none).
   */
  unsure?(request: string, code: string | undefined, cause?: AccessCause | undefined): void;
  /**
   * The interface's own initialisation (`initState`, its operation id): it was handed to
   * the bridge (`handed`), it has no answer
   * (`unsure`; `code` as above), or it was answered (`settled`: a receipt that ends it;
   * `refused`: that receipt is a denial, with its code, and `local` when the bridge says
   * that this initialisation never left the page: superseded by a newer version, not bound,
   * a preview, suspended. Absent, the bridge does not say where the refusal came from).
   * It is not a request of the person and is in none of the lists above.
   */
  init?(operationId: string, how: "handed" | "unsure" | "settled" | "refused", code?: string, cause?: AccessCause | undefined, local?: boolean): void;
}
/**
 * The same adapters, with a note of which requests of the person are unanswered: from the
 * call until a receipt that ends the request ("uncertain" does not: it is still open). The
 * create-if-absent initialisation is not something the person did: it is told apart (`init`).
 */
export function trackAdapters<T extends Tracked>(adapters: T, waiting: Waiting): T {
  const out: T = { ...adapters };
  const propose = adapters.proposeState;
  if (propose) {
    out.proposeState = (effect, reply) => {
      if (effect.type === "initState") {
        waiting.init?.(effect.operationId, "handed");
        return propose(effect, (receipt) => {
          const told = receipt as { type: string; code?: unknown; suspensionCause?: unknown; local?: unknown };
          waiting.init?.(effect.operationId, told.type === "uncertain" ? "unsure" : told.type === "denied" ? "refused" : "settled", typeof told.code === "string" ? told.code : undefined, isSuspensionCause(told.suspensionCause) ? told.suspensionCause : undefined, told.local === true);
          reply(receipt);
        });
      }
      if (effect.type !== "proposeState") return propose(effect, reply);
      const request = `w:${effect.operationId}`;
      waiting.started(request);
      propose(effect, (receipt) => {
        // The bridge's receipts, which have two forms the session's type does not name: "withdrawn", and a code on "uncertain".
        const told = receipt as { type: string; code?: unknown; suspensionCause?: unknown };
        if (told.type === "accepted" || told.type === "conflict" || told.type === "denied" || told.type === "withdrawn") waiting.answered(request);
        else if (told.type === "uncertain") waiting.unsure?.(request, typeof told.code === "string" ? told.code : undefined, isSuspensionCause(told.suspensionCause) ? told.suspensionCause : undefined);
        reply(receipt);
      });
    };
  }
  const emit = adapters.emitAction;
  if (emit) {
    out.emitAction = (effect, reply) => {
      const request = `a:${effect.requestId}`;
      waiting.started(request);
      emit(effect, (receipt) => {
        if ((receipt as { uncertain?: boolean }).uncertain !== true) waiting.answered(request);
        else waiting.unsure?.(request, undefined);
        reply(receipt);
      });
    };
  }
  return out;
}
