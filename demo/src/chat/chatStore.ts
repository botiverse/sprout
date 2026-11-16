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
import type { ChatAgentMessage, ChatDelivery, ChatMessage, ChatSendResponse, ChatUserMessage, ServerEvent } from "../../../demo-server/src/wire";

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

// ---- the timeline: the log and what this viewer has just sent ------------------------------

/**
 * A message this viewer has just sent, shown at once (the local echo): the person's
 * words and the agent's row with its "thinking" indicator, before the server has said
 * anything. It is NOT in the log: `timeline` draws it with the log's rows until the log
 * has its two messages, or until the send failed.
 */
export interface PendingSend {
  clientMessageId: string;
  user: ChatUserMessage;
  agent: ChatAgentMessage;
  /**
   * The send was answered 503 RESULT_UNCONFIRMED. The message may or may not be saved; the
   * echo STAYS (it is neither failed nor "not sent") and is settled against the log that
   * is read again once a server is confirmed ready (`sendStates`). `readyCount`: how many
   * such confirmations there had been when it went unconfirmed.
   */
  unconfirmed?: { readyCount: number };
}
export function pendingSend(clientMessageId: string, text: string, viewerId: string, delivery: ChatDelivery, targetId: string | null, at: number = Date.now()): PendingSend {
  const user: ChatUserMessage = { kind: "user", id: `pending-u-${clientMessageId}`, seq: Number.MAX_SAFE_INTEGER - 1, version: 0, at, actorId: `viewer:${viewerId}`, clientMessageId, text };
  const agent: ChatAgentMessage = { kind: "agent", id: `pending-a-${clientMessageId}`, seq: Number.MAX_SAFE_INTEGER, version: 0, at, turnId: "", cause: { kind: "generate", userMessageId: user.id, ...(targetId === null ? {} : { targetMessageId: targetId }) }, status: "running", text: "", tools: [], delivery, provider: "", surface: null, sourceRevision: 0 };
  return { clientMessageId, user, agent };
}

export interface TimelineRow {
  /** The row's React key, the same before and after the server's message takes the echo's place. */
  key: string;
  message: ChatMessage;
  /** Drawn from the local echo, not from the log. */
  echo: boolean;
}

/**
 * The rows of the timeline, in order: the log's messages, then what is left of the echoes.
 *
 * KEYS. A person's message and the answer to it are keyed by the sender's own id of the
 * message (`clientMessageId`), which the echo has from the first moment and the log's
 * messages have too (the answer through its `cause.userMessageId`). So the echo's two rows
 * BECOME the log's rows: an update of the same elements, not an unmount and a mount (the
 * thinking indicator, the reveal and the scroll anchor go on). The log's epoch is in every
 * key: an id that comes again from ANOTHER log is another row, so the old one's surface,
 * guest instance and coordinator are disposed.
 *
 * NO GAP. The two messages of a send reach a viewer as two events, the person's first. The
 * echo is therefore given up one row at a time: its person's row when the log has that
 * message, its agent's row only when the log has the ANSWER to it. Between the two events
 * the row of the answer is still the echo's. (Giving both up at the first event left a
 * moment, 6 to 30 ms in a browser, with no agent row at all: a flash and a remount.)
 */
export function timeline(state: Pick<ChatState, "messages" | "epoch">, pending: readonly PendingSend[], notKept?: ReadonlySet<string>): TimelineRow[] {
  const byId = new Map(state.messages.map((m) => [m.id, m]));
  const pair = (kind: "u" | "a", actorId: string, clientMessageId: string) => `${state.epoch}:${kind}:${actorId}:${clientMessageId}`;
  const rows: TimelineRow[] = state.messages.map((message) => {
    if (message.kind === "user") return { key: pair("u", message.actorId, message.clientMessageId), message, echo: false };
    const asked = message.cause.kind === "generate" ? byId.get(message.cause.userMessageId) : undefined;
    return { key: asked?.kind === "user" ? pair("a", asked.actorId, asked.clientMessageId) : `${state.epoch}:${message.id}`, message, echo: false };
  });
  for (const echo of pending) {
    const sent = state.messages.find((m): m is ChatUserMessage => m.kind === "user" && m.clientMessageId === echo.clientMessageId && m.actorId === echo.user.actorId);
    if (!sent) rows.push({ key: pair("u", echo.user.actorId, echo.clientMessageId), message: echo.user, echo: true });
    const answered = sent !== undefined && state.messages.some((m) => m.kind === "agent" && m.cause.kind === "generate" && m.cause.userMessageId === sent.id);
    // A message the server came back without has no answer on its way: only its own row stays, to be sent again.
    if (!answered && !notKept?.has(echo.clientMessageId)) rows.push({ key: pair("a", echo.user.actorId, echo.clientMessageId), message: echo.agent, echo: true });
  }
  return rows;
}

/** What a person's message of this viewer is, beyond being in the timeline. */
export type SendState =
  /** Its send was answered "unconfirmed" and no server has been confirmed ready since. */
  | "unconfirmed"
  /** A ready server's log, read again, does not have it. It can be sent again (the same message: same id). */
  | "not-kept";

/**
 * The state of every send that went unconfirmed, by clientMessageId.
 *
 * While the server takes no changes (`holding`), or no server has been confirmed ready
 * since the send (`readyCount` has not grown), it is "unconfirmed": whatever a log read
 * meanwhile shows, for a halted server's memory may hold the very messages it could not
 * confirm. After a confirmation the log that was read again decides: the message is in it
 * (then it is an ordinary message and has NO state here: `settled` names it, to let go of
 * its echo), or it is not ("not-kept").
 */
export function sendStates(messages: readonly ChatMessage[], pending: readonly PendingSend[], readyCount: number, holding: boolean): { states: Map<string, SendState>; settled: string[] } {
  const states = new Map<string, SendState>();
  const settled: string[] = [];
  for (const echo of pending) {
    if (!echo.unconfirmed) continue;
    if (holding || readyCount <= echo.unconfirmed.readyCount) states.set(echo.clientMessageId, "unconfirmed");
    else if (messages.some((m) => m.kind === "user" && m.clientMessageId === echo.clientMessageId && m.actorId === echo.user.actorId)) settled.push(echo.clientMessageId);
    else states.set(echo.clientMessageId, "not-kept");
  }
  return { states, settled };
}
