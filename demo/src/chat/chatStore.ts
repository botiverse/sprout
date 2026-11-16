/**
 * One viewer's copy of a channel's message log, as a reducer over the server's events
 * (demo-server wire.ts: `messages`, `hello`, `message`, `message-text`). Pure: no React,
 * no network. Every viewer of the channel, the sender included, draws from this and from
 * nothing else, so two viewers side by side cannot disagree about what was said.
 *
 * Rules:
 *   - `messages` (sent on connect, before `hello`) replaces the log; a `hello` that no
 *     `messages` came before means the channel is empty (a server started afresh);
 *   - `message` is a whole message: it replaces the copy held unless that one is newer
 *     (its `version`), so an event that arrives late or twice changes nothing;
 *   - `message-text` appends at its offset. Text that is already there is not added again;
 *     text that would leave a hole is not taken (the whole message follows when the turn
 *     ends, and on every reconnect);
 *   - an object that did not change is the same object afterwards (rows are memoised on it);
 *   - message ids are unique only inside ONE server log. `messages` and `hello` carry the
 *     log's identity (`logId`); when it is not the one held, or when the log is emptied (a
 *     `hello` with no `messages` before it), nothing held is kept or reused and `epoch`
 *     grows: the view keys its rows and its feeds by it, so a new `a_1` of another log is
 *     never drawn with what an old `a_1` left behind.
 */
import type { ChatAgentMessage, ChatMessage, ChatSendResponse, ServerEvent } from "../../../demo-server/src/wire";

export interface ChatState {
  /** The log is known (a `hello` arrived). Before that the page shows a skeleton, not "empty". */
  loaded: boolean;
  /** A `messages` event arrived since the last `hello` (see the header). */
  fresh: boolean;
  /** Oldest first, by `seq`. */
  messages: readonly ChatMessage[];
  /** The server log these messages are of (null: not said yet, or a server that says none). */
  logId: string | null;
  /** Grows whenever what is held was dropped as a whole (another log, or the log emptied). */
  epoch: number;
}

export const EMPTY_CHAT: ChatState = { loaded: false, fresh: false, messages: [], logId: null, epoch: 0 };

const textOf = (message: ChatMessage): string => message.text;

/** `next` unless `held` is the same or newer. */
function newer(held: ChatMessage | undefined, next: ChatMessage): ChatMessage {
  if (!held) return next;
  if (held.version > next.version) return held;
  if (held.version === next.version && textOf(held).length >= textOf(next).length) return held;
  return next;
}

function upsert(messages: readonly ChatMessage[], next: ChatMessage): readonly ChatMessage[] {
  const index = messages.findIndex((m) => m.id === next.id);
  if (index === -1) return [...messages, next].sort((a, b) => a.seq - b.seq);
  const kept = newer(messages[index], next);
  if (kept === messages[index]) return messages;
  const out = [...messages];
  out[index] = kept;
  return out;
}

export function reduceChat(state: ChatState, event: ServerEvent): ChatState {
  if (event.type === "messages") {
    const logId = event.logId ?? state.logId;
    // Another log: its ids mean other messages. Nothing held is compared or kept.
    const other = state.logId !== null && logId !== state.logId;
    const held = new Map(other ? [] : state.messages.map((m) => [m.id, m]));
    // The server's log as it is now. A copy held here that says exactly the same stays the same object.
    const messages = [...event.messages]
      .sort((a, b) => a.seq - b.seq)
      .map((m) => {
        const old = held.get(m.id);
        return old && old.version === m.version && textOf(old) === textOf(m) ? old : m;
      });
    return { loaded: state.loaded, fresh: true, messages, logId, epoch: other ? state.epoch + 1 : state.epoch };
  }
  if (event.type === "hello") {
    const logId = event.logId ?? state.logId;
    // `messages` of this connect already took the log (and its identity) over.
    if (state.fresh) return { ...state, loaded: true, fresh: false, logId };
    // No log came before this hello: the channel is empty. What was held is of the past.
    const dropped = state.messages.length > 0 || (state.logId !== null && logId !== state.logId);
    return { loaded: true, fresh: false, messages: dropped ? [] : state.messages, logId, epoch: dropped ? state.epoch + 1 : state.epoch };
  }
  if (event.type === "message") {
    const messages = upsert(state.messages, event.message);
    return messages === state.messages ? state : { ...state, messages };
  }
  if (event.type === "message-text") {
    const index = state.messages.findIndex((m) => m.id === event.messageId);
    const held = state.messages[index];
    if (!held || held.kind !== "agent" || (held.status !== "running" && held.status !== "queued")) return state;
    if (event.offset > held.text.length) return state;
    const known = held.text.slice(event.offset, event.offset + event.text.length);
    // Text that disagrees with what is held is not mixed in; the whole message will say which is right.
    if (!event.text.startsWith(known)) return state;
    const rest = event.text.slice(known.length);
    if (!rest) return state;
    const messages = [...state.messages];
    messages[index] = { ...held, text: held.text + rest };
    return { ...state, messages };
  }
  return state;
}

/** The answer of POST /api/chat/send: the two messages it made, in case their events are still on the way. */
export function applySent(state: ChatState, response: ChatSendResponse): ChatState {
  const messages = upsert(upsert(state.messages, response.userMessage), response.agentMessage);
  return messages === state.messages ? state : { ...state, messages };
}

const open = (m: ChatMessage): m is ChatAgentMessage => m.kind === "agent" && (m.status === "running" || m.status === "queued");

/** What the agent is doing in this channel, for the composer: one turn at a time. */
export function agentActivity(state: ChatState): { busy: boolean; stoppable: ChatAgentMessage | null } {
  const running = state.messages.filter(open);
  // Stop exists for an answer to a message (its turn has a cancel endpoint); a reply to an action runs to its end.
  return { busy: running.length > 0, stoppable: running.find((m) => m.cause.kind === "generate" && m.status === "running") ?? null };
}

/** The replies to actions that came from this message's interface, oldest first. */
export function repliesTo(messages: readonly ChatMessage[], messageId: string): ChatAgentMessage[] {
  return messages.filter((m): m is ChatAgentMessage => m.kind === "agent" && m.cause.kind === "action" && m.cause.messageId === messageId);
}

/** The name a message's author is shown under. A viewer id is a claim (the demo has no
 *  accounts): the page's two viewers call themselves you-… and mate-…. */
export function authorOf(actorId: string): { name: string; initials: string; teammate: boolean } {
  return /^viewer:mate-/.test(actorId) ? { name: "Teammate", initials: "T", teammate: true } : { name: "You", initials: "Y", teammate: false };
}
