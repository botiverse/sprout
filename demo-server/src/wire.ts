/**
 * What goes over HTTP between the demo page and the demo server. Types and pure
 * functions only (no node, no DOM): the page imports this file too.
 *
 * The state / action shapes are @sprout-ui/state-action's (ProposeStateInput,
 * ProposeStateOutcome, EmitActionInput, EmitActionOutcome, SurfaceIdentity); this file
 * adds the envelopes around them and the events of the server's SSE stream.
 */
import type { PrimitivesVersion } from "@genui/protocol";
import type { EmitActionInput, EmitActionOutcome, JsonObject, ProposeStateInput, ProposeStateOutcome, SurfaceIdentity } from "@sprout-ui/state-action";

export const MAX_ID_CHARS = 200;
export const VIEWER_ID = /^[A-Za-z0-9_-]{1,64}$/;
/** The id in a fence's info string: ```genui id=todos */
export const SURFACE_ID = /^[A-Za-z0-9_.-]{1,64}$/;

/** A confirmed state of one surface. */
export interface Snapshot {
  identity: SurfaceIdentity;
  revision: number;
  state: JsonObject;
}

/** A snapshot pushed to the viewers of a scope. `origin`: the write that made this
 *  revision (null for the snapshot sent on connect). A viewer uses it to recognise the
 *  echo of its own write, whose answer it gets on the request itself. It says nothing
 *  else: in particular not whether the state is durable (that is `committed`).
 *
 *  `committed`: whether THIS snapshot (its full identity, its revision AND its state) is
 *  CONFIRMED PERSISTED.
 *    true:  the server built it from its record of the last confirmed commit (app.ts,
 *           `confirmedSnapshots`): the snapshot that a persist() wrote and that returned
 *           (written, renamed into place, the directory synced), or the file the server
 *           started from once that was synced; and the server is not halted. This server
 *           will never, after any restart, be at a lower revision of this surface's
 *           generation, nor give this revision number to another state. A reader may take
 *           "the state exists at this revision" as a fact that stays one.
 *    false: anything else, sent as memory holds it: memory is AHEAD of that record (a
 *           change in the engine whose persist() has not returned, or one whose result was
 *           unconfirmed after the rename), the server is HALTED (the event `halted`; also
 *           a connect's greeting during the halt), or nothing was confirmed since the start.
 *           Also false where the platform cannot sync a directory (durableFile.ts tolerates
 *           EINVAL / ENOTSUP, and any error on win32): the write stands, but it is not
 *           confirmed, so it is never sent as committed.
 *           After a restart the server may be at a lower revision and reuse this number.
 *           Shown, never built on.
 *  It is NOT derived from the host being healthy, nor from `origin` (a live push may be
 *  false, a greeting true). The server sets it on every snapshot it sends, whatever the
 *  transport (event stream, long poll, WebSocket; also an event replayed from its log,
 *  which is the event as it was sent), and on GET /api/state, by the same rule. ABSENT (a
 *  server older than this field): not declared; a reader treats it as false. A reader that
 *  does not know the field ignores it. */
export interface StatePush extends Snapshot {
  origin: { actorId: string; operationId: string } | null;
  committed?: boolean;
}

export interface ProposeRequest {
  viewerId: string;
  input: ProposeStateInput;
}
export interface ProposeResponse {
  outcome: ProposeStateOutcome;
}

/** What the page says about the gesture behind an action. The token itself
 *  (@sprout-ui/state-action's UserActivationToken) cannot leave the page: it is verified
 *  and consumed there. The server records this claim; it cannot check it. */
export interface GestureClaim {
  sessionInstanceId: string;
  runtimeEpoch: number;
  frameRevision: number;
}
export interface ActionRequest {
  viewerId: string;
  input: EmitActionInput;
  gesture: GestureClaim;
}
export interface ActionResponse {
  outcome: EmitActionOutcome;
}

export interface GenerateRequest {
  viewerId: string;
  prompt: string;
  /** The surface the answer is for, and the source it has now (context for the model;
   *  the scripted provider replays it when the prompt names none of its canned sources). */
  surface?: { identity: SurfaceIdentity; currentSource?: string };
  /** true: the answer is `{ streamId }` at once and the events are read by long poll
   *  (GET /api/generate/<streamId>?after=<n>) instead of from this response's body. */
  poll?: boolean;
}

// ---- the chat (a channel's message log) --------------------------------------------------

/** How an agent message reaches its readers: "stream" (text deltas while the model
 *  writes; the interface is drawn progressively) or "oneshot" (nothing but "working"
 *  until the turn has ended; then the whole message, and the interface from its complete
 *  source in one step). The sender chooses; every reader of the channel sees the same. */
export type ChatDelivery = "stream" | "oneshot";

/** POST /api/chat/send. `clientMessageId` makes a resend the same message (never a second turn). */
export interface ChatSendRequest {
  viewerId: string;
  scopeId: string;
  clientMessageId: string;
  text: string;
  /** Default "stream". */
  delivery?: ChatDelivery;
  /** The message is ABOUT the interface of this earlier agent message (the person chose
   *  it, for example with "Change this interface"). The host checks that the message is
   *  in this channel and has an interface; the turn is then bound to THAT surface: a block
   *  with its id is a new version of it (same identity, saved state kept), and no new
   *  surface is made. Without it a message can only read earlier interfaces. */
  target?: { messageId: string };
}
export interface ChatSendResponse {
  userMessage: ChatUserMessage;
  agentMessage: ChatAgentMessage;
  /** This clientMessageId was sent before: these are the messages it made then. */
  duplicate: boolean;
}
export interface ChatMessagesResponse {
  messages: ChatMessage[];
}

interface ChatMessageBase {
  id: string;
  /** The message's place in its channel: grows by one per message, never reused. */
  seq: number;
  /** Grows with every change of the message that is announced whole (a `message` event). */
  version: number;
  /** ms since the epoch, the server's clock. */
  at: number;
}
export interface ChatUserMessage extends ChatMessageBase {
  kind: "user";
  /** "viewer:<viewerId>": a claim, as everywhere in this demo. */
  actorId: string;
  clientMessageId: string;
  text: string;
  /** The message was sent about the interface of this earlier message (ChatSendRequest.target).
   *  Part of what a clientMessageId stands for: a resend must name the same target. */
  targetMessageId?: string;
}
export type ChatCause =
  /** The answer to a person's message. `targetMessageId`: the earlier message whose
   *  interface the person's message was about (ChatSendRequest.target). */
  | { kind: "generate"; userMessageId: string; targetMessageId?: string }
  /** The answer to an action from the interface of the message `messageId`. */
  | { kind: "action"; actionId: string; action: string; label: string; actorId: string; messageId: string; surfaceId: string };
export interface ChatAgentMessage extends ChatMessageBase {
  kind: "agent";
  /** The agent turn that writes it. For a generate turn this is also its stream id (Stop: POST /api/generate/<turnId>/cancel). */
  turnId: string;
  cause: ChatCause;
  /** queued: an accepted action waiting for the agent. cancelled: stopped by a person. */
  status: "queued" | "running" | "done" | "failed" | "cancelled";
  /** Everything the agent said so far (prose and fenced blocks). */
  text: string;
  tools: string[];
  error?: string;
  delivery: ChatDelivery;
  provider: string;
  /** The message's OWN surface (an answer to a person's message has one; a reply to an
   *  action has none: it speaks about the surface of the message the action came from). */
  surface: SurfaceIdentity | null;
  /** The surface's present source: the first complete block of the finished answer, or
   *  what a later reply replaced it with. Absent until the answer has finished with a block. */
  source?: string;
  /** 0: no source yet. 1: the answer's own. +1 for every new version an action's reply
   *  sent. Same surface identity, same saved state, whatever the number. */
  sourceRevision: number;
  /** A reply that carried a new version of the interface of another message. */
  revises?: { messageId: string; sourceRevision: number };
}
export type ChatMessage = ChatUserMessage | ChatAgentMessage;

/** Why an agent turn runs. */
export type TurnCause =
  | { kind: "generate"; surfaceId: string | null }
  | { kind: "action"; actionId: string; surfaceId: string; action: string; actorId: string };

/** One agent turn of a scope's conversation, as it is stored and listed. */
export interface TurnEntry {
  turnId: string;
  cause: TurnCause;
  status: "running" | "done" | "failed";
  /** Everything the agent said in the turn (prose and fenced blocks). */
  text: string;
  /** One line per tool call. */
  tools: string[];
  error?: string;
}

/** The events of GET /api/events (SSE `event:` is the `type`). */
export type ServerEvent =
  /** `logId`: the identity of the server's durable log (made with its data file, kept
   *  across restarts of the same data directory). Message ids and surface ids are only
   *  unique INSIDE one log: a server started on an empty directory gives out `a_1` /
   *  `ui-1` again. A reader that sees another `logId` drops everything it held. */
  | { type: "hello"; scopeId: string; provider: string; logId?: string }
  | ({ type: "snapshot" } & StatePush)
  | { type: "turn-start"; scopeId: string; turnId: string; cause: TurnCause }
  | { type: "turn-text"; scopeId: string; turnId: string; text: string }
  | { type: "turn-tool"; scopeId: string; turnId: string; line: string }
  | { type: "turn-end"; scopeId: string; turnId: string; status: "done" | "failed"; error?: string }
  /**
   * The server HALTED: a commit was renamed into place and could not be made durable
   * (app.ts, persist). Sent once to every scope that is being read when it happens, and
   * at the end of what a connect is owed for as long as it lasts. From here until the
   * server is started again no write is taken (503 NOT_READY) and no turn runs; a message
   * that was `running` gets no further event. What the reader holds is NOT thereby wrong
   * (it is what the file under its name holds), but the last change it saw, or sent, is
   * unconfirmed: after the restart the log is read again and is what it is.
   */
  | { type: "halted"; scopeId: string; code: "DURABILITY_UNCONFIRMED"; message: string }
  /** The channel's whole message log, oldest first. Sent on connect BEFORE `hello`, and
   *  only when the channel has messages: a `hello` without it means "no messages". */
  | { type: "messages"; scopeId: string; messages: ChatMessage[]; logId?: string }
  /** One message, whole: new, or changed (its `version` grew). */
  | { type: "message"; scopeId: string; message: ChatMessage }
  /** More text of a running agent message ("stream" delivery only): `text` starts at the
   *  UTF-16 `offset` of the message's text. */
  | { type: "message-text"; scopeId: string; messageId: string; offset: number; text: string; /** The server's clock (ms) when it published this piece: for measuring, nothing reads it to decide. */ at?: number };

/**
 * The events of POST /api/generate (SSE). One response is one stream: `start` names it,
 * every `text` carries its sequence number (from 1, no gaps) and the UTF-16 offset of
 * its first character in the whole answer, and only `done` completes it, with the
 * answer's length in UTF-16 code units. A response that ends without `done` is not
 * complete: the reader must not finish a source from it.
 */
export type GenerateEvent =
  | { type: "start"; streamId: string; provider: string }
  | { type: "text"; seq: number; offset: number; text: string }
  | { type: "tool"; line: string }
  | { type: "done"; length: number }
  /**
   * The turn failed. `code`, when there, says that the SERVER halted under the stream (a
   * commit was renamed into place and could not be made durable; app.ts, persist), and
   * that this is not an ordinary failure of the answer:
   *   "RESULT_UNCONFIRMED": this answer's own end was written and is not confirmed kept;
   *   "NOT_READY": another commit went unconfirmed; this answer was stopped, its end not saved.
   * Either way nothing can be sent until the server is started again (every write: 503
   * NOT_READY), and what the channel holds then is what the file held: read the log again.
   */
  | { type: "error"; message: string; code?: "RESULT_UNCONFIRMED" | "NOT_READY" }
  /** The turn was stopped on request (POST /api/generate/<streamId>/cancel) or because
   *  nobody polled its stream any more. Like `error`, it completes nothing. */
  | { type: "cancelled"; reason: "stop" | "abandoned" };

/**
 * The long-poll transport (for a page behind something that holds streamed bodies back).
 *
 * GET /api/events?scopeId&viewerId&poll=1[&after=<seq>]. Without `after`: what a fresh
 * streaming connect delivers first (hello, the scope's current snapshots), at once, each
 * carrying the log's present sequence number, which is also `next`. With `after`: the
 * scope's events after that number, at once when there are some, else when the next one
 * happens or after the hold time (then `events` is empty). `resync: true`: the number is
 * older than the server's bounded log or not one of its numbers; ask again without `after`.
 */
export interface EventsPollResponse {
  resync?: true;
  events: (ServerEvent & { seq: number })[];
  /** The `after` of the next request. */
  next: number;
}

/**
 * A generate turn has ONE stream id and one numbered event log, whichever transport
 * started it: the id of a streamed turn (its `start` event) can be polled too, and gets
 * the same events at the same positions. Polling an id never starts a model run.
 *
 * POST /api/generate with `poll: true` answers `{ streamId }`; then
 * GET /api/generate/<streamId>?after=<n> answers the stream's events n+1, n+2, ... in
 * order (the same events the streamed response carries, `start` first), at once when
 * there are some, else when the next one happens or after the hold time. `next` is the
 * count of events so far (the `after` of the next request); `ended`: the stream's one
 * terminal event (`done`, `error` or `cancelled`) is at or before `next`, nothing follows.
 */
export interface GeneratePollStart {
  streamId: string;
}
export interface GeneratePollResponse {
  events: GenerateEvent[];
  next: number;
  ended: boolean;
  /** `after` is older than what the stream's bounded log still holds: the events between
   *  are gone. `events` is then empty and this is the stream as it stands at `next`. */
  resync?: GenerateResync;
}

/**
 * A generate stream as it stands, for a reader whose position the log can no longer
 * serve. NOT "the tail": the WHOLE answer text so far (`text`, from offset 0; `offset` is
 * its length in UTF-16 code units, where the next segment starts; `segments` is the seq
 * of the last text segment inside it) and the stream's explicit lifecycle state. The
 * reader replaces what it holds with this (after checking that what it holds is a prefix
 * of it) and goes on from `next`; it never appends later segments behind a hole, and the
 * server never runs the model again to rebuild history. `tool` lines that were dropped
 * are not repeated (they are display only).
 */
export interface GenerateResync {
  streamId: string;
  provider: string;
  text: string;
  offset: number;
  segments: number;
  state: "running" | "completed" | "cancelled" | "error";
  /** completed: the answer's length (the `done` event's). */
  length?: number;
  /** cancelled */
  reason?: "stop" | "abandoned";
  /** error */
  message?: string;
  /** error: the `error` event's code, when it had one (the server halted under the stream). */
  code?: "RESULT_UNCONFIRMED" | "NOT_READY";
}

// ---- the WebSocket transport (GET /api/ws, upgraded) ----------------------------------------
//
// One socket per viewer carries what the other two transports carry in several requests:
// the scope's events and generate streams. Text frames, one JSON value each. The numbers
// are the SAME as the long-poll transport's: the scope's event log (`seq`, echoed back as
// `after` to resume) and a generate stream's positions (`n` = the event's place in the
// stream's log, 1 = `start`). A socket that dropped is replaced by a new one that says
// where its reader was; the server answers from the same logs and never runs a model again.
//
// The access token is the first frame, not part of the URL: `{ type: "auth", token }`
// within the server's time limit (3 s), else the socket is closed (4401).

/** Close codes of this protocol. */
export const WS_CLOSE = { unauthorized: 4401, protocol: 4400, slow: 4408, stale: 4409 } as const;

export type WsClientFrame =
  | { type: "auth"; token: string }
  /** The scope's events from now on. Without `after`: the greeting of a fresh connect
   *  first (messages, hello, snapshots). With `after`: the events after that number, or,
   *  when the log cannot answer for it, `resync: true` and the greeting. One subscription
   *  per socket; a second one replaces the first. */
  | { type: "subscribe"; scopeId: string; viewerId: string; after?: number }
  /** Starts a generate turn (the body of POST /api/generate). `id` is the caller's name
   *  for the answers on this socket. */
  | { type: "generate"; id: string; body: unknown }
  /** Goes on reading a stream that exists (any transport started it) after position `after`. Never a new run. */
  | { type: "generate-resume"; id: string; streamId: string; after: number }
  /** Answer to the server's `beat`. */
  | { type: "pong" };

export type WsServerFrame =
  | { type: "ready" }
  /** The answer to `subscribe`: what a connect is owed first (empty when resumed), and the number to resume after. */
  | { type: "subscribed"; scopeId: string; resync: boolean; events: ServerEvent[]; next: number }
  /** One event of the scope's log. */
  | { type: "event"; seq: number; event: ServerEvent }
  /** One event of a generate stream, at position `n`. */
  | { type: "generate"; id: string; n: number; event: GenerateEvent }
  /** The reader's position is older than the stream's log: the stream as it stands at `n`. */
  | { type: "generate-resync"; id: string; n: number; resync: GenerateResync }
  /** The request was refused before any event (a cap, a bad body, no such stream). */
  | { type: "generate-error"; id: string; status: number; code: string; message: string }
  /** Sent every heartbeat interval, so a reader can tell a dead socket from a quiet one. */
  | { type: "beat" }
  | { type: "error"; code: string; message: string };

export interface ErrorBody {
  error: { code: string; message: string };
}

/** An identity with its fields in one order, so that JSON texts of the same identity are equal. */
export function normalIdentity(identity: SurfaceIdentity): SurfaceIdentity {
  return { scopeId: identity.scopeId, surfaceId: identity.surfaceId, surfaceGeneration: identity.surfaceGeneration, stateSchemaVersion: identity.stateSchemaVersion };
}

export function sameIdentity(a: SurfaceIdentity, b: SurfaceIdentity): boolean {
  return a.scopeId === b.scopeId && a.surfaceId === b.surfaceId && a.surfaceGeneration === b.surfaceGeneration && a.stateSchemaVersion === b.stateSchemaVersion;
}

/** An injective text of (scopeId, surfaceId): a JSON array, never a joined string. */
/**
 * The version of the portable primitives this host draws every surface with, and the one
 * its agent is told about: ONE choice for both sides. The page mounts each SproutSurface
 * with it (demo/src/primitives.ts, which also checks that the renderer draws it) and the
 * system prompt's guide is generated for it (systemPrompt.ts), so the model is told exactly
 * what the page will draw. /2 adds `opacity` on a span to /1.
 */
export const HOST_PRIMITIVES_VERSION = "portable-primitives/2" as const satisfies PrimitivesVersion;

export function surfaceKey(scopeId: string, surfaceId: string): string {
  return JSON.stringify([scopeId, surfaceId]);
}
