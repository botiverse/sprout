/**
 * The composer's rules, without the DOM: what a key does, when a message can be sent and
 * what the person is told when it cannot, and the "Streaming" preference.
 */
import type { ChatDelivery } from "../../../demo-server/src/wire";
import { accessWords } from "../access";
import type { AccessCause, ConnectionStatus } from "../serverClient";

export interface KeyLike {
  key: string;
  shiftKey?: boolean;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  /** An input method is composing (the Enter that confirms a candidate is not a send). */
  isComposing?: boolean;
  keyCode?: number;
}

/** Enter sends; Shift+Enter (and Alt+Enter) is a new line; an input method's Enter is its own. */
export function composerKey(event: KeyLike): "send" | "newline" | "none" {
  if (event.key !== "Enter") return "none";
  if (event.isComposing || event.keyCode === 229) return "none";
  if (event.shiftKey || event.altKey) return "newline";
  return "send";
}

export const MAX_MESSAGE_CHARS = 4000;

export interface ComposerInput {
  hasToken: boolean;
  link: ConnectionStatus;
  /** The agent is answering (or an action waits for it): one turn at a time. */
  agentBusy: boolean;
  /** This composer's own send has no answer yet. */
  sending: boolean;
  text: string;
  /** The server is up but takes no changes (durability.ts): the sentence for it. */
  hold?: string | null | undefined;
  /** The server answers, and does not accept this page (ServerConnection.accessRefused). */
  accessRefused?: boolean | undefined;
  /** Why (ServerConnection.accessCause): the token hint is said only for "authentication". */
  accessCause?: AccessCause | null | undefined;
}
/** Under the composer while the server does not accept this page's access token ("authentication"). The other causes: access.ts. */
export const ACCESS_REFUSED = accessWords("authentication").composer;
export interface ComposerStatus {
  /** The text field cannot be typed in. */
  disabled: boolean;
  canSend: boolean;
  /** Why not, in a sentence; null when a message can be written. */
  reason: string | null;
}

export function composerStatus(input: ComposerInput): ComposerStatus {
  const blocked = (reason: string, disabled = true): ComposerStatus => ({ disabled, canSend: false, reason });
  if (!input.hasToken) return blocked("You need the demo's access link to write here: open the page with the #token=… address the server printed when it started.");
  // Said before "can't be reached": a server that answers, and says why it takes nothing, is not unreachable.
  if (input.hold) return blocked(input.hold);
  // Also a server that answers: it is not "unreachable", it does not accept this page.
  if (input.accessRefused) return blocked(accessWords(input.accessCause).composer);
  if (input.link === "connecting") return blocked("Connecting to the demo server…");
  if (input.link === "unreachable" || input.link === "no-token") return blocked("The demo server can't be reached right now. You can write again when it is back.");
  if (input.sending) return blocked("Sending…");
  // Typing ahead is fine while the agent works; sending is not (the server runs one turn at a time).
  if (input.agentBusy) return blocked("The agent is answering. You can send when it has finished, or stop it.", false);
  const text = input.text.trim();
  if (!text) return { disabled: false, canSend: false, reason: null };
  if (input.text.length > MAX_MESSAGE_CHARS) return blocked(`This message is ${input.text.length - MAX_MESSAGE_CHARS} characters over the limit of ${MAX_MESSAGE_CHARS}.`, false);
  return { disabled: false, canSend: true, reason: null };
}

export const SUGGESTIONS = ["A lunch poll for the team", "A release checklist I can tick off", "A trip packing list with a 'what's missing?' button", "A small expense splitter"] as const;

// ---- the "Streaming" switch -------------------------------------------------------------

const STREAMING_KEY = "sprout.chat.streaming";
type Store = Pick<Storage, "getItem" | "setItem">;

/** On unless this browser was told otherwise. A store that throws (private mode) is "on". */
export function readStreaming(store: Store | null | undefined): boolean {
  try {
    return store?.getItem(STREAMING_KEY) !== "off";
  } catch {
    return true;
  }
}
export function writeStreaming(store: Store | null | undefined, on: boolean): void {
  try {
    store?.setItem(STREAMING_KEY, on ? "on" : "off");
  } catch {
    // A preference that cannot be kept is still in effect for this page.
  }
}
export const deliveryOf = (streaming: boolean): ChatDelivery => (streaming ? "stream" : "oneshot");

/** A message id of this page's own making (the server keeps it: a resend is the same message). */
export function newClientMessageId(random: () => string = () => crypto.randomUUID()): string {
  return `m-${random().replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40)}`;
}
