/**
 * "Change this interface": a message that is sent ABOUT the interface of an earlier
 * message (wire.ts, ChatSendRequest.target). Pure: which message can be chosen, what the
 * composer holds and when it lets go of it, the request's body, which earlier interface a
 * person's message was about, and what a block in an answer is drawn as.
 *
 * The server decides everything that matters: it checks the target, binds the turn to
 * that surface, and only a block with THAT surface's id becomes its new version (the
 * owner message gets the new source, `sourceRevision + 1`, saved state kept; the answer
 * says so in `revises`). The answer itself never has a surface of its own, so the page
 * never draws a second live interface for it.
 */
import type { ChatAgentMessage, ChatDelivery, ChatMessage, ChatSendRequest } from "../../../demo-server/src/wire";

/** A finished interface: an agent message with a surface whose source is saved. (The server's own rule for a target.) */
export function canChange(message: ChatMessage | undefined | null): message is ChatAgentMessage {
  return !!message && message.kind === "agent" && message.surface !== null && message.source !== undefined && message.status !== "running" && message.status !== "queued";
}

/** The message the composer's target id stands for in this log, or null: an id that is
 *  not there (another log, a message that went) or no longer an interface is no target. */
export function resolveTarget(messages: readonly ChatMessage[], targetId: string | null): ChatAgentMessage | null {
  if (targetId === null) return null;
  const found = messages.find((m) => m.id === targetId);
  return canChange(found) ? found : null;
}

export interface SendInput {
  viewerId: string;
  scopeId: string;
  clientMessageId: string;
  text: string;
  delivery: ChatDelivery;
  /** The message whose interface this one is about, if the person chose one. */
  targetId: string | null;
}
/** The body of POST /api/chat/send. `target` is there only when one was chosen. */
export function chatSendBody(input: SendInput): ChatSendRequest {
  const { targetId, ...rest } = input;
  return targetId === null ? rest : { ...rest, target: { messageId: targetId } };
}

/** The same words about the same interface (or about none) are the same message when sent again. */
export function sameAttempt(held: { text: string; targetId: string | null } | null, text: string, targetId: string | null): boolean {
  return held !== null && held.text === text && held.targetId === targetId;
}

export type SendOutcome = { ok: true } | { ok: false; status?: number | undefined; code?: string | undefined };
/** The server said the chosen message is not one with an interface in this channel (any more). */
export const targetGone = (sentTargetId: string | null, outcome: SendOutcome): boolean => sentTargetId !== null && !outcome.ok && outcome.status === 404 && outcome.code === "NOT_FOUND";

/**
 * The composer's target after a send that went out with `sentTargetId`. Sent: it is let
 * go. Failed: it is kept with the words (they are still in the box), except when the
 * server said the target is gone. A target the person chose meanwhile (`held` is another
 * one) is theirs and stays.
 */
export function targetAfterSend(held: string | null, sentTargetId: string | null, outcome: SendOutcome): string | null {
  if (held !== sentTargetId) return held;
  if (outcome.ok) return null;
  return targetGone(sentTargetId, outcome) ? null : held;
}

/** Escape in the textbox lets go of the target only when nothing is written (else Escape is the text's). */
export function escapeClearsTarget(event: { key: string; isComposing?: boolean | undefined }, text: string, hasTarget: boolean): boolean {
  return hasTarget && event.key === "Escape" && !event.isComposing && text === "";
}

/**
 * Which earlier interface each person's message was about: user message id -> target
 * message id. A user message has no field for it; the answer to it has
 * (`cause.targetMessageId`), and every viewer gets that answer with the message.
 */
export function aboutIndex(messages: readonly ChatMessage[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const m of messages) if (m.kind === "agent" && m.cause.kind === "generate" && m.cause.targetMessageId !== undefined) map.set(m.cause.userMessageId, m.cause.targetMessageId);
  return map;
}

/** The earlier message an answer was asked about (a message sent with a target), or null. */
export const targetOf = (message: ChatAgentMessage): string | null => (message.cause.kind === "generate" ? (message.cause.targetMessageId ?? null) : null);

/**
 * What the place of a fenced block in an agent message is drawn as.
 *   - "surface": the message's own interface (its first block);
 *   - "revising": the answer is still being written and this block is a new version of
 *     ANOTHER message's interface (a reply to an action, or a message sent about an
 *     interface): a line that says so. Never a second live interface, and never the source;
 *   - "revision": finished, and the server made it the new version of that interface;
 *   - "unchanged": the message was sent about an interface and ended with a block that
 *     did not become its new version (another id, or the answer was stopped or broke off
 *     inside the block): said plainly, instead of a block that could never respond;
 *   - "extra": any other block this page does not draw;
 *   - "none": nothing (an extra block while the answer is still open).
 * `first`: the block is the first one of the answer that is not the message's own.
 */
export type BlockDraw = "surface" | "revising" | "revision" | "unchanged" | "extra" | "none";
export function blockDraw(message: ChatAgentMessage, block: { index: number; complete: boolean }): BlockDraw {
  if (message.surface !== null && block.index === 0) return "surface";
  const open = message.status === "running" || message.status === "queued";
  const first = message.surface === null && block.index === 0;
  const aboutAnother = message.surface === null && (message.cause.kind === "action" || targetOf(message) !== null);
  if (open) return first && aboutAnother ? "revising" : "none";
  // One line per answer, at its first block: which block it was is the server's to say (`revises`).
  if (message.revises) return first ? "revision" : "none";
  if (targetOf(message) !== null) return first ? "unchanged" : "none";
  return "extra";
}
