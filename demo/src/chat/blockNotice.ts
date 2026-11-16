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
 *     emits both in the result of its dispatch). That is the association, by the real
 *     request ids (`operationId`, `requestId`); no clock is involved, so outcomes of one
 *     click that arrive seconds apart are still one, and two clicks a moment apart are two;
 *   - `watchAdapters(adapters, ...)`: the host adapters `proposeState` / `emitAction` as
 *     they are, with the receipt each request is answered with read on its way to the
 *     surface (`outcomeOfWrite`, `outcomeOfAction`).
 * A request whose effect was never noted is its own gesture: its outcome is told by itself.
 *
 * RULES.
 *   - a refusal makes a notice; another refusal of the SAME gesture is added to it, so one
 *     press gives one sentence that covers both;
 *   - a success of the same gesture does not clear it, it is told too ("your change was
 *     saved, but the agent was not told", "not saved; the agent was still told");
 *   - any outcome of ANOTHER gesture replaces it: a success clears it, a refusal is the
 *     new notice;
 *   - it can be dismissed;
 *   - the sentence says what became of the person's input and whether the agent was told.
 *     Codes stay out of it (they are in "Details", as before).
 */
import type { SproutHostAdapters } from "@genui/renderer-react";
import type { ResultReceipt, StateReceipt } from "@genui/session";

/** How one request of the person ended. `code` is for "Details", never for a sentence. */
export type OutcomeResult =
  /** write: "saved" | "unsupported" (refused by the page, whole) | "denied" | "conflict" (someone else's write came first; this one's change is taken back). */
  | { kind: "write"; result: "saved" | "unsupported" | "denied" | "conflict"; code?: string }
  /** action: "sent" (accepted for the agent) | "not-sent" (it never left the page) | "conflict" (the state it stood on changed first) | "denied" (the server refused it). */
  | { kind: "action"; result: "sent" | "not-sent" | "conflict" | "denied"; code?: string };
export type Outcome = OutcomeResult & {
  /** The gesture (one dispatch of the surface) the request came from. Any string; equal means the same gesture. */
  gesture: string;
};

export interface BlockNotice {
  gesture: string;
  /** Why the change was not saved; null: no write of this gesture was refused. */
  write: "unsupported" | "conflict" | "limit" | "refused" | null;
  /** Why the agent was not told; null: no action of this gesture was refused. */
  action: "gesture" | "write-not-saved" | "conflict" | "limit" | "refused" | null;
  /** A write of the same gesture WAS saved (with a refused action). */
  saved: boolean;
  /** An action of the same gesture DID reach the agent (with a refused write). */
  told: boolean;
}
export interface NoticeState {
  notice: BlockNotice | null;
  /** What has worked so far of the gesture that was heard of last (a refusal that follows is told with it). */
  worked: { gesture: string; write: boolean; action: boolean } | null;
}
export const NO_NOTICE: NoticeState = { notice: null, worked: null };

const writeWhy = (outcome: Outcome): NonNullable<BlockNotice["write"]> =>
  outcome.result === "unsupported" ? "unsupported" : outcome.result === "conflict" ? "conflict" : outcome.code === "LIMIT_EXCEEDED" ? "limit" : "refused";
const actionWhy = (outcome: Outcome): NonNullable<BlockNotice["action"]> =>
  outcome.result === "conflict" ? "conflict"
    : outcome.result === "not-sent" ? (outcome.code === "WRITE_NOT_SAVED" ? "write-not-saved" : "gesture")
      : outcome.code === "LIMIT_EXCEEDED" ? "limit" : "refused";

export function reduceNotice(state: NoticeState, outcome: Outcome): NoticeState {
  const held = state.notice;
  const same = held !== null && held.gesture === outcome.gesture;
  const before = state.worked?.gesture === outcome.gesture ? state.worked : null;
  if (outcome.result === "saved" || outcome.result === "sent") {
    const flag = outcome.kind === "write" ? "write" : "action";
    const worked = before?.[flag] ? before : { gesture: outcome.gesture, write: before?.write ?? false, action: before?.action ?? false, [flag]: true };
    // The other half of the gesture that was refused: said with it.
    const notice = !same ? null : outcome.kind === "write" ? (held.saved || held.write !== null ? held : { ...held, saved: true }) : held.told || held.action !== null ? held : { ...held, told: true };
    return notice === held && worked === state.worked ? state : { notice, worked };
  }
  if (same) {
    if (outcome.kind === "write") return held.write !== null ? state : { ...state, notice: { ...held, write: writeWhy(outcome), saved: false } };
    return held.action !== null ? state : { ...state, notice: { ...held, action: actionWhy(outcome), told: false } };
  }
  // Another gesture's refusal: what was said before is over, this is what happened now.
  if (outcome.kind === "write") return { notice: { gesture: outcome.gesture, write: writeWhy(outcome), action: null, saved: false, told: before?.action ?? false }, worked: before };
  return { notice: { gesture: outcome.gesture, write: null, action: actionWhy(outcome), saved: before?.write ?? false, told: false }, worked: before };
}

export const dismissNotice = (state: NoticeState): NoticeState => (state.notice === null ? state : { ...state, notice: null });

const WRITE: Record<NonNullable<BlockNotice["write"]>, string> = {
  unsupported: "this interface tried something this page does not support",
  conflict: "someone else changed this first, and the interface now shows what they saved",
  limit: "the server is at a limit and takes no more changes for now",
  refused: "the server refused it",
};
const ACTION: Record<NonNullable<BlockNotice["action"]>, string> = {
  gesture: "the page could not tie the request to your click. Try it once more",
  "write-not-saved": "the change it came with was not saved",
  conflict: "what it was based on changed first. Look at the interface as it is now and try again",
  limit: "the server is at a limit. Try again later",
  refused: "the server refused it",
};

/** One or two sentences: what became of what the person did, and whether the agent was told. */
export function noticeText(notice: BlockNotice): string {
  if (notice.write !== null) {
    const what = notice.action !== null || notice.told ? "That click" : "That change";
    const put = notice.write === "conflict" ? "" : " What you entered was put back to what is saved.";
    return `${what} was not saved: ${WRITE[notice.write]}.${put} ${notice.told ? "The agent was still told about the click." : "Nothing was sent to the agent."}`;
  }
  if (notice.action === null) return "";
  const why = ACTION[notice.action];
  return notice.saved ? `Your change was saved, but the agent was not told: ${why}.` : `Nothing was sent to the agent: ${why}. What is saved in this interface was not changed.`;
}

// ---- outcomes from what every bridge has: a result's effects, and the receipts ---------------

const MAX_NOTED = 256;
type NotedEffect = { type: string; operationId?: string; requestId?: string };

/** Which gesture a request belongs to: the effects of one session result are one gesture. */
export class GestureBook {
  private count = 0;
  private readonly byRequest = new Map<string, string>();

  /** Call with every result of the surface (`onResult`), before its effects are executed. */
  note(effects: readonly NotedEffect[] | undefined): void {
    const requests = (effects ?? []).flatMap((effect) => (effect.type === "proposeState" && effect.operationId !== undefined ? [`w:${effect.operationId}`] : effect.type === "emitAction" && effect.requestId !== undefined ? [`a:${effect.requestId}`] : []));
    if (requests.length === 0) return;
    const gesture = `g${++this.count}`;
    for (const request of requests) this.byRequest.set(request, gesture);
    // Old requests are answered long since; the book stays small.
    for (const request of this.byRequest.keys()) {
      if (this.byRequest.size <= MAX_NOTED) break;
      this.byRequest.delete(request);
    }
  }
  /** The gesture of a write (`operationId`) or an action (`requestId`); one that was never noted is its own. */
  of(kind: "write" | "action", id: string): string {
    const request = `${kind === "write" ? "w" : "a"}:${id}`;
    return this.byRequest.get(request) ?? request;
  }
}

/** How a write ended, from its receipt. null: not an end (no answer yet, or a snapshot). */
export function outcomeOfWrite(receipt: StateReceipt): OutcomeResult | null {
  if (receipt.type === "accepted") return { kind: "write", result: "saved" };
  if (receipt.type === "conflict") return { kind: "write", result: "conflict" };
  if (receipt.type === "denied") return { kind: "write", result: receipt.code === "UNSUPPORTED_CAPABILITY" ? "unsupported" : "denied", code: receipt.code };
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
export function watchAdapters<T extends Watched>(adapters: T, book: GestureBook, tell: (outcome: Outcome) => void): T {
  const out: T = { ...adapters };
  const propose = adapters.proposeState;
  if (propose) {
    out.proposeState = (effect, reply) => {
      if (effect.type !== "proposeState") return propose(effect, reply);
      propose(effect, (receipt) => {
        reply(receipt);
        const outcome = outcomeOfWrite(receipt);
        if (outcome) tell({ ...outcome, gesture: book.of("write", effect.operationId) });
      });
    };
  }
  const emit = adapters.emitAction;
  if (emit) {
    out.emitAction = (effect, reply) =>
      emit(effect, (receipt) => {
        reply(receipt);
        const outcome = outcomeOfAction(receipt);
        if (outcome) tell({ ...outcome, gesture: book.of("action", effect.requestId) });
      });
  }
  return out;
}
