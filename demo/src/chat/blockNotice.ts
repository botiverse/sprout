/**
 * What a block says, on itself and in plain words, when something the person did in it
 * was refused or failed: a write of shared state that was not saved, an action that did
 * not reach the agent. Pure: a reducer over the pane host's interactions (hostAdapter.ts,
 * PaneInteraction) and the sentence for what it holds. Without it the only trace of
 * "I pressed Submit, my text went away and nothing was sent" was a code inside "Details".
 *
 * Rules:
 *   - a refusal makes a notice; a second refusal of the SAME gesture (a handler that writes
 *     and then calls the agent: both arrive within a moment) is added to it, so one press
 *     gives one sentence that covers both;
 *   - the next interaction of the block that works clears it. A success of the same
 *     gesture does not: it is told too ("your change was saved, but the agent was not
 *     told", "not saved; the agent was still told");
 *   - it can be dismissed;
 *   - the sentence says what became of the person's input and whether the agent was told.
 *     Codes stay out of it (they are in "Details", as before).
 */
import type { PaneInteraction } from "../hostAdapter";

/** Interactions this close together (ms) are one gesture's. */
export const SAME_GESTURE_MS = 1500;

export interface BlockNotice {
  /** When the gesture's first refusal was. */
  at: number;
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
  /** The last write that was saved, to say so when the action after it is refused. */
  savedAt: number | null;
}
export const NO_NOTICE: NoticeState = { notice: null, savedAt: null };

const writeWhy = (interaction: PaneInteraction): NonNullable<BlockNotice["write"]> =>
  interaction.result === "unsupported" ? "unsupported" : interaction.result === "conflict" ? "conflict" : interaction.code === "LIMIT_EXCEEDED" ? "limit" : "refused";
const actionWhy = (interaction: PaneInteraction): NonNullable<BlockNotice["action"]> =>
  interaction.result === "conflict" ? "conflict"
    : interaction.result === "not-sent" ? (interaction.code === "WRITE_NOT_SAVED" ? "write-not-saved" : "gesture")
      : interaction.code === "LIMIT_EXCEEDED" ? "limit" : "refused";

/** `at`: when the interaction's end became known (any clock that only grows). */
export function reduceNotice(state: NoticeState, interaction: PaneInteraction, at: number): NoticeState {
  const held = state.notice;
  const same = held !== null && at - held.at <= SAME_GESTURE_MS;
  const worked = interaction.result === "saved" || interaction.result === "sent";
  if (worked) {
    const savedAt = interaction.kind === "write" ? at : state.savedAt;
    // Something of the block works again: what was said is over.
    if (!same) return held === null && savedAt === state.savedAt ? state : { notice: null, savedAt };
    // The other half of the gesture that was refused: said with it.
    const notice = interaction.kind === "write" ? (held.saved || held.write !== null ? held : { ...held, saved: true }) : held.told || held.action !== null ? held : { ...held, told: true };
    return notice === held && savedAt === state.savedAt ? state : { notice, savedAt };
  }
  if (same) {
    if (interaction.kind === "write") return held.write !== null ? state : { ...state, notice: { ...held, write: writeWhy(interaction), saved: false } };
    return held.action !== null ? state : { ...state, notice: { ...held, action: actionWhy(interaction), told: false } };
  }
  if (interaction.kind === "write") return { ...state, notice: { at, write: writeWhy(interaction), action: null, saved: false, told: false } };
  return { ...state, notice: { at, write: null, action: actionWhy(interaction), saved: state.savedAt !== null && at - state.savedAt <= SAME_GESTURE_MS, told: false } };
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
