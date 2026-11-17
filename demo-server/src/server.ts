/**
 * The demo server's HTTP face (node:http, no framework). It binds 127.0.0.1 only.
 *
 *   GET  /api/health
 *   GET  /api/state?scopeId&surfaceId&surfaceGeneration&stateSchemaVersion&viewerId
 *   POST /api/state/propose   { viewerId, input: ProposeStateInput }      -> { outcome }
 *   POST /api/action          { viewerId, input: EmitActionInput, gesture } -> { outcome }
 *   GET  /api/events?scopeId&viewerId      SSE: hello, snapshot, turn-start/-text/-tool/-end
 *   GET  /api/events?scopeId&viewerId&poll=1[&after=<seq>]   the same events by long poll:
 *                                          JSON { events: [{ seq, ... }], next } | { resync: true, ... }
 *   GET  /api/conversation?scopeId
 *   POST /api/generate        { viewerId, prompt, surface? }   SSE: start, text, tool, done | error | cancelled
 *   POST /api/generate        { ..., poll: true }              JSON { streamId }, then
 *   GET  /api/generate/<streamId>?after=<n>                    JSON { events, next, ended, resync? } (long poll;
 *                                                              the id of a streamed turn works too: one stream, one log)
 *   POST /api/generate/<streamId>/cancel                       JSON { cancelled } (streamed or polled)
 *   POST /api/chat/send       { viewerId, scopeId, clientMessageId, text, delivery?, target? } -> { userMessage, agentMessage, duplicate }
 *                             (a new message of the channel and the agent's answer to it, which has its own
 *                             surface; the answer arrives as the scope's events: message, message-text;
 *                             Stop is POST /api/generate/<agentMessage.turnId>/cancel)
 *   GET  /api/chat/messages?scopeId                            JSON { messages } (the channel's log, oldest first)
 *   POST /api/agent-tool      (the claude-cli provider's MCP server; its own per-turn secret)
 *   GET  /api/ws              upgraded to a WebSocket (the `ws` package): the scope's events and
 *                             generate streams on ONE socket, with the long-poll transport's
 *                             numbers (wire.ts, WsClientFrame / WsServerFrame). The token is the
 *                             first frame, never in the URL; Host and Origin are checked as below.
 *
 * Every /api/* request but the last needs the demo access token in `x-sprout-token`
 * (random, made at start, printed once): a model turn may spend a personal login. A
 * request with an Origin or Host that is not this machine's loopback is refused.
 * `viewerId` is a CLAIM: this demo has no accounts. It keeps two panes apart; it
 * authorises nothing a stranger with the token could not do anyway.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createReadStream, statSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, resolve, sep } from "node:path";
import type { Duplex } from "node:stream";
import { WebSocketServer } from "ws";
import type { WebSocket } from "ws";
import { CapError, DemoApp, DurabilityError, HaltedError, UnconfirmedError } from "./app";
import type { AppOptions, ChatTurn } from "./app";
import { DataFileError } from "./dataFile";
import type { DataFileErrorCode } from "./dataFile";
import { EventLog } from "./pollLog";
import { sseEvent } from "./sse";
import { RequestError, isRecord, parseAction, parseChatSend, parseGenerate, parseGesture, parseIdentity, parsePropose, parseViewer } from "./validate";
import type { ChatMessagesResponse, ChatSendResponse, ErrorBody, EventsPollResponse, GenerateEvent, GeneratePollResponse, GeneratePollStart, GenerateResync, WsClientFrame, WsServerFrame } from "./wire";
import { MAX_ID_CHARS, WS_CLOSE } from "./wire";

export interface ServerOptions extends AppOptions {
  /** Default: 32 random bytes. */
  accessToken?: string;
  /** Characters of a generate prompt. Default 4000. */
  maxPromptChars?: number;
  /** A directory of static files (the built demo page) served from this origin: GET and
   *  HEAD only, files inside the directory only. The page itself needs no token (it holds
   *  nothing); every /api request still does. */
  staticDir?: string;
  /** One extra host name (a tunnel's, exact, lower case) whose Host and Origin are accepted
   *  beside loopback, for showing the demo to someone outside this machine. The server
   *  still listens on 127.0.0.1 only and every /api request still needs the token. */
  publicHost?: string;
  /** How long a long poll with nothing to say is held before it answers empty. Default 20 s. */
  pollHoldMs?: number;
  /** A polled generate stream that nobody polls for this long is cancelled (the turn is
   *  aborted, a model child process is killed). Default 60 s. */
  pollAbandonMs?: number;
  /** How long an ended stream can still be read. Default 60 s. */
  pollKeepMs?: number;
  /** A streamed generate whose response was closed without the cancel endpoint (the
   *  reader left, or is switching to polls of the same stream id) is kept running this
   *  long for a first poll, then cancelled as abandoned. Default 5 s. */
  streamGraceMs?: number;
  /** Events a generate stream's log keeps (a ring). A poller behind it gets `resync`:
   *  the whole answer so far and the stream's state. Default 2000. */
  generateLogEvents?: number;
  /** A WebSocket that has not sent its `auth` frame after this long is closed. Default 3 s. */
  wsAuthMs?: number;
  /** Every this long a socket is pinged (and sent a `beat`); one that did not answer the
   *  previous ping is dropped. Default 20 s: it also keeps a tunnel from closing a quiet socket. */
  wsHeartbeatMs?: number;
  /** Bytes a socket may have waiting to be written. A reader slower than that is dropped
   *  (it reconnects and resumes from its number): nothing is queued without bound and
   *  nothing is skipped. Default 4 MiB. */
  wsMaxBufferedBytes?: number;
}

/** One generate turn as the HTTP face knows it, from its `start` event on. */
interface Turn {
  streamId: string | null;
  abort: AbortController;
  /** Why it was aborted from here, if it was. */
  reason: "stop" | "abandoned" | null;
  /** Its one terminal event (done, error, cancelled) was sent. */
  ended: boolean;
  /** The turn's events, numbered 1.. in order, for both transports: a bounded ring. */
  log: EventLog<GenerateEvent>;
  /** What a resync needs: the provider's name, the whole answer so far, the seq of its
   *  last segment, and the terminal event once there is one. */
  provider: string;
  text: string;
  segments: number;
  terminal: GenerateEvent | null;
  /** Poll requests being answered or held. */
  polls: number;
  /** A streamed response is attached and open. */
  attached: boolean;
  /** WebSockets reading this stream. */
  sockets: number;
  /** A chat turn: its readers follow the scope's events, not this stream, so that nobody
   *  polls the stream is not "abandoned" (the turn's deadline still ends it). */
  chat: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

/** The file a URL path names inside `root`, or null: no path leaves the directory, by
 *  "..", by an encoded separator, by a NUL or by an absolute path. */
export function staticFile(root: string, urlPath: string): string | null {
  let path: string;
  try {
    path = decodeURIComponent(urlPath);
  } catch {
    return null;
  }
  if (path.includes("\0") || path.includes("\\") || !path.startsWith("/")) return null;
  if (path.endsWith("/")) path += "index.html";
  const base = resolve(root);
  const file = resolve(base, `.${path}`);
  if (file !== base && !file.startsWith(base + sep)) return null;
  try {
    return statSync(file).isFile() ? file : null;
  } catch {
    return null;
  }
}

export interface DemoServer {
  /** The host. NOT READY (below): there is none, and reading this throws. */
  readonly app: DemoApp;
  /**
   * null when the server works. Else why it does not, until the process is started again:
   *
   *   - the data file could not be loaded or migrated (dataFile.ts, DataFileError). There
   *     is no host: every route but the health answers 503 NOT_READY, no turn runs, and
   *     this server writes nothing to the data directory. (What the failed load itself
   *     left there, the error says: nothing, a backup, or with
   *     LEGACY_MIGRATION_UNCONFIRMED the migrated file in the original's place.)
   *   - DURABILITY_UNCONFIRMED: a commit of the running host was renamed into place and
   *     could not be made durable (app.ts, persist). The host halted: the request of that
   *     commit got 503 RESULT_UNCONFIRMED, every write and turn after it 503 NOT_READY,
   *     reads still answer.
   *
   * GET /api/health answers 503 with this, to a caller with the token.
   */
  readonly notReady: { code: DataFileErrorCode | "DURABILITY_UNCONFIRMED"; reason: string } | null;
  readonly accessToken: string;
  /** Listens on 127.0.0.1. Port 0: any free port. */
  listen(port?: number): Promise<{ port: number; url: string }>;
  url(): string;
  close(): Promise<void>;
  /** As a crash: connections dropped, nothing more written to disk. */
  kill(): Promise<void>;
}

const MAX_BODY_BYTES = 1 << 20;
const LOOPBACK = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;

function equalSecret(given: unknown, expected: string): boolean {
  if (typeof given !== "string") return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  if (!/^application\/json\b/.test(request.headers["content-type"] ?? "")) throw new RequestError(415, "UNSUPPORTED_MEDIA_TYPE", "the body must be application/json");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new RequestError(413, "PAYLOAD_TOO_LARGE", `the body is over ${MAX_BODY_BYTES} bytes`);
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    throw new RequestError(400, "INVALID_REQUEST", "the body is not JSON");
  }
}

function json(response: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "content-length": Buffer.byteLength(text) });
  response.end(text);
}

function startSse(response: ServerResponse): void {
  // no-transform and the comment padding keep a proxy or tunnel in front of this server from
  // holding the first small events back (seen through a Cloudflare quick tunnel).
  // Every event is written to the socket when it is made: no Nagle delay on small writes.
  response.socket?.setNoDelay(true);
  response.writeHead(200, { "content-type": process.env.SPROUT_STREAM_CONTENT_TYPE || "text/event-stream", "cache-control": "no-cache, no-store, no-transform", connection: "keep-alive", "x-accel-buffering": "no" });
  response.write(`: ${" ".repeat(2048)}\n\n`);
}

/** A page of another site (or a name that resolves here) is not a client of this server:
 *  the one rule for every HTTP request and for the WebSocket upgrade. */
function originRule(publicHost: string | undefined): (request: IncomingMessage) => boolean {
  const allowedName = (name: string): boolean => LOOPBACK.test(name) || (publicHost !== undefined && name.toLowerCase() === publicHost);
  return (request) => {
    const origin = request.headers.origin;
    return allowedName(request.headers.host ?? "") && (origin === undefined || allowedName(origin.replace(/^(https?|wss?):\/\//, "")));
  };
}

/**
 * The server when its data file could not be loaded. It has NO host and no engine: there
 * is nothing behind it that could take a write, run a turn or touch the data directory.
 *
 * WHY IT STAYS UP instead of ending with an error: under a service manager that restarts
 * what fails, an exit is a loop of starts that each fail the same way, with the reason
 * scrolling by in a log; the page then sees a connection that is refused, which looks
 * like any outage. Up, the reason is ONE log line and is there for as long as the state
 * lasts: GET /api/health (503, with the code and the reason, for a caller with the token),
 * and every request of the page gets 503 NOT_READY instead of a dead socket. What must not
 * happen cannot: no empty engine exists that a write could land in. The price is that the
 * process looks alive to a supervisor; the health route is what a check must read.
 */
function notReadyServer(options: ServerOptions, error: DataFileError): DemoServer {
  const accessToken = options.accessToken ?? randomBytes(32).toString("hex");
  const allowedRequest = originRule(options.publicHost);
  const notReady = { code: error.code, reason: error.reason };
  let address = "";
  options.log?.(`NOT READY (${error.code}): ${error.message}. The server stays up and answers 503 NOT_READY; it takes no write and runs no turn. See GET /api/health.`);
  const server: Server = createServer((request, response) => {
    const path = (request.url ?? "/").split("?")[0]!;
    const fail = (status: number, code: string, message: string) => json(response, status, { error: { code, message } } satisfies ErrorBody);
    request.resume();
    if (!allowedRequest(request)) return fail(403, "FORBIDDEN_ORIGIN", "only this machine's loopback may call this server");
    // The reason names a file of this machine: only for a caller with the token. (The
    // turn secret of /api/agent-tool belongs to no turn here: there is none.)
    if (!path.startsWith("/api/") || !equalSecret(request.headers["x-sprout-token"], accessToken)) return fail(503, "NOT_READY", "the demo server is not ready: its data could not be loaded (the operator finds the reason at /api/health)");
    if (path === "/api/health" && request.method === "GET") return json(response, 503, { ok: false, ready: false, provider: options.provider.name, model: options.provider.model, notReady });
    fail(503, "NOT_READY", `the demo server is not ready (${notReady.code}): ${notReady.reason}`);
  });
  server.on("upgrade", (_request: IncomingMessage, socket: Duplex) => {
    socket.on("error", () => socket.destroy());
    socket.end("HTTP/1.1 503 Service Unavailable\r\nconnection: close\r\ncontent-length: 0\r\n\r\n");
  });
  const stop = () =>
    new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  return {
    get app(): DemoApp {
      throw new Error(`the server is not ready (${notReady.code}): it has no host`);
    },
    notReady,
    accessToken,
    url: () => address,
    listen: (port = 0) =>
      new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, "127.0.0.1", () => {
          const bound = (server.address() as AddressInfo).port;
          address = `http://127.0.0.1:${bound}`;
          resolve({ port: bound, url: address });
        });
      }),
    close: stop,
    kill: stop,
  };
}

export function createDemoServer(options: ServerOptions): DemoServer {
  let loaded: DemoApp;
  try {
    loaded = new DemoApp(options);
  } catch (error) {
    // Only what dataFile.ts refused (what is true of the file then, the error says). Anything
    // else that stops a host from being made is not known to be safe to stay up over.
    if (!(error instanceof DataFileError)) throw error;
    return notReadyServer(options, error);
  }
  const app = loaded;
  const accessToken = options.accessToken ?? randomBytes(32).toString("hex");
  const maxPrompt = options.maxPromptChars ?? 4000;
  const holdMs = options.pollHoldMs ?? 20_000;
  const abandonMs = options.pollAbandonMs ?? 60_000;
  const keepMs = options.pollKeepMs ?? 60_000;
  const graceMs = options.streamGraceMs ?? 5_000;
  const logEvents = options.generateLogEvents ?? 2000;
  const wsAuthMs = options.wsAuthMs ?? 3000;
  const wsHeartbeatMs = options.wsHeartbeatMs ?? 20_000;
  const wsMaxBuffered = options.wsMaxBufferedBytes ?? 4 << 20;
  const open = new Set<ServerResponse>();
  const sockets = new Set<WebSocket>();
  const allowedRequest = originRule(options.publicHost);
  /** streamId -> the turn: running ones (to cancel), and polled ones until they are dropped. */
  const turns = new Map<string, Turn>();
  let address = "";

  /** Holds a long poll until the log gets an event, the hold time passes or the reader leaves. */
  const hold = (response: ServerResponse, log: EventLog<unknown>) =>
    new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        stopWaiting();
        response.off("close", done);
        open.delete(response);
        resolve();
      };
      const timer = setTimeout(done, holdMs);
      const stopWaiting = log.onAppend(done);
      response.on("close", done);
      open.add(response);
    });
  const cursor = (query: URLSearchParams): number | null => {
    const text = query.get("after");
    if (text === null) return null;
    const after = Number(text);
    if (text === "" || !Number.isSafeInteger(after) || after < 0) throw new RequestError(400, "INVALID_REQUEST", "after must be a sequence number");
    return after;
  };

  /** Starts a generate turn. Its events go to `deliver`; the same rules for both transports:
   *  the caps throw before anything is delivered, and exactly one terminal event ends it. */
  const startTurn = (body: ReturnType<typeof parseGenerate>, deliver: (event: GenerateEvent, turn: Turn) => void, chat?: ChatTurn): { turn: Turn; finished: Promise<void> } => {
    let count = 0;
    const log = new EventLog<GenerateEvent>({ nextSeq: () => ++count, floor: 0, maxEvents: logEvents, maxAgeMs: Infinity, now: Date.now });
    const turn: Turn = { streamId: null, abort: new AbortController(), reason: null, ended: false, log, provider: "", text: "", segments: 0, terminal: null, polls: 0, attached: false, sockets: 0, chat: chat !== undefined };
    const send = (event: GenerateEvent) => {
      // One terminal event per stream, whatever the engine says after it.
      if (turn.ended) return;
      if (event.type === "start") {
        turn.streamId = event.streamId;
        turn.provider = event.provider;
        turns.set(event.streamId, turn);
      }
      // A turn stopped from here ends as `cancelled`, saying why; the stored turn keeps the engine's own words.
      const out: GenerateEvent = event.type === "error" && turn.reason ? { type: "cancelled", reason: turn.reason } : event;
      if (out.type === "text") {
        turn.text += out.text;
        turn.segments = out.seq;
      }
      if (out.type === "done" || out.type === "error" || out.type === "cancelled") {
        turn.ended = true;
        turn.terminal = out;
      }
      log.append(out);
      deliver(out, turn);
      if (turn.ended) watch(turn);
    };
    const { poll: _poll, ...request } = body;
    return { turn, finished: app.generate(body.actorId, request, send, turn.abort.signal, chat) };
  };
  /** A turn nobody reads (no poll in flight, no open streamed response) is stopped as
   *  abandoned after `idleMs`; an ended one is kept for a while, then dropped. */
  const watch = (turn: Turn, idleMs = abandonMs): void => {
    clearTimeout(turn.timer);
    if (turn.polls > 0 || ((turn.attached || turn.sockets > 0) && !turn.ended) || (turn.chat && !turn.ended)) return;
    turn.timer = setTimeout(() => {
      if (turn.ended) return void (turns.get(turn.streamId!) === turn && turns.delete(turn.streamId!));
      turn.reason ??= "abandoned";
      turn.abort.abort();
    }, turn.ended ? keepMs : idleMs);
    turn.timer.unref();
  };
  /** The stream as it stands, for a poller the log can no longer serve (wire.ts, GenerateResync). */
  const resyncOf = (turn: Turn): GenerateResync => {
    const end = turn.terminal;
    const base = { streamId: turn.streamId!, provider: turn.provider, text: turn.text, offset: turn.text.length, segments: turn.segments };
    if (!end) return { ...base, state: "running" };
    if (end.type === "done") return { ...base, state: "completed", length: end.length };
    if (end.type === "cancelled") return { ...base, state: "cancelled", reason: end.reason };
    return { ...base, state: "error", message: end.type === "error" ? end.message : "the turn failed", ...(end.type === "error" && end.code ? { code: end.code } : {}) };
  };

  const queryIdentity = (query: URLSearchParams) =>
    parseIdentity({ scopeId: query.get("scopeId"), surfaceId: query.get("surfaceId"), surfaceGeneration: Number(query.get("surfaceGeneration")), stateSchemaVersion: Number(query.get("stateSchemaVersion")) });
  const queryScope = (query: URLSearchParams): string => {
    const scopeId = query.get("scopeId");
    if (!scopeId || scopeId.length > MAX_ID_CHARS) throw new RequestError(400, "INVALID_REQUEST", "scopeId is required");
    return scopeId;
  };

  async function route(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const path = url.pathname;
    const method = request.method ?? "GET";
    if (!allowedRequest(request)) throw new RequestError(403, "FORBIDDEN_ORIGIN", "only this machine's loopback may call this server");
    if (!path.startsWith("/api/")) {
      if (!options.staticDir || (method !== "GET" && method !== "HEAD")) throw new RequestError(404, "NOT_FOUND", "no such path");
      // The raw path, not URL's: "/a/../b" must be judged as it was sent.
      const file = staticFile(options.staticDir, (request.url ?? "/").split(/[?#]/)[0]!);
      if (!file) throw new RequestError(404, "NOT_FOUND", "no such file");
      response.writeHead(200, { "content-type": CONTENT_TYPES[extname(file).toLowerCase()] ?? "application/octet-stream", "content-length": statSync(file).size, "x-content-type-options": "nosniff", "cache-control": "no-cache" });
      if (method === "HEAD") return void response.end();
      createReadStream(file).pipe(response);
      return;
    }

    if (path === "/api/agent-tool" && method === "POST") {
      const tools = app.bridge(String(request.headers["x-sprout-turn-secret"] ?? ""));
      if (!tools) throw new RequestError(401, "UNAUTHORIZED", "no running turn has this secret");
      const body = await readJson(request);
      if (!isRecord(body) || !isRecord(body.input)) throw new RequestError(400, "INVALID_REQUEST", "tool and input are required");
      const input = body.input;
      if (body.tool === "read_state") return json(response, 200, await tools.readState(String(input.surfaceId)));
      if (body.tool === "patch_state") return json(response, 200, await tools.patchState(String(input.surfaceId), input.key as string, input.value as never, input.expectedRevision as number));
      throw new RequestError(400, "INVALID_REQUEST", "unknown tool");
    }

    if (!equalSecret(request.headers["x-sprout-token"], accessToken)) throw new RequestError(401, "UNAUTHORIZED", "the demo access token is missing or wrong (open the page with the #token=... the server printed)");

    if (path === "/api/health" && method === "GET") {
      // A commit that could not be confirmed halted the host (app.ts, persist): said here, as a server that never became ready says it.
      if (app.halted) return json(response, 503, { ok: false, ready: false, provider: app.provider.name, model: app.provider.model, notReady: app.halted });
      return json(response, 200, { ok: true, provider: app.provider.name, model: app.provider.model });
    }

    if (path === "/api/state" && method === "GET") {
      const read = app.readForViewer(parseViewer(url.searchParams.get("viewerId")), queryIdentity(url.searchParams));
      if (!read) throw new RequestError(409, "GENERATION_MISMATCH", "this is not the surface's live generation");
      // `committed`: by the rule of a pushed snapshot (wire.ts, StatePush; app.ts toSend): true only for the confirmed record's snapshot of a host that is not halted.
      return json(response, 200, { snapshot: read.snapshot, committed: read.committed });
    }

    if (path === "/api/state/propose" && method === "POST") {
      const body = await readJson(request);
      if (!isRecord(body)) throw new RequestError(400, "INVALID_REQUEST", "the body must be an object");
      const outcome = app.propose(parseViewer(body.viewerId), parsePropose(body.input));
      // 507: the record quota. The body is the outcome either way.
      return json(response, outcome.kind === "denied" && outcome.message === DemoApp.RECORDS_FULL ? 507 : 200, { outcome });
    }

    if (path === "/api/action" && method === "POST") {
      const body = await readJson(request);
      if (!isRecord(body)) throw new RequestError(400, "INVALID_REQUEST", "the body must be an object");
      const { status, outcome } = app.action(parseViewer(body.viewerId), parseAction(body.input), parseGesture(body.gesture));
      return json(response, status, { outcome });
    }

    if (path === "/api/conversation" && method === "GET") return json(response, 200, { turns: app.conversation(queryScope(url.searchParams)) });

    if (path === "/api/events" && method === "GET") {
      parseViewer(url.searchParams.get("viewerId"));
      const scopeId = queryScope(url.searchParams);
      if (url.searchParams.get("poll") === "1") {
        const after = cursor(url.searchParams);
        if (after === null) return json(response, 200, app.pollConnect(scopeId));
        const log = app.pollLog(scopeId);
        let read = log.read(after);
        if (!read.resync && read.events.length === 0) {
          await hold(response, log);
          if (response.destroyed) return;
          read = log.read(after);
        }
        return json(response, 200, (read.resync ? { resync: true, events: [], next: read.next } : { events: read.events.map(({ seq, event }) => ({ ...event, seq })), next: read.next }) satisfies EventsPollResponse);
      }
      startSse(response);
      open.add(response);
      const unsubscribe = app.subscribe(scopeId, (event) => void response.write(sseEvent(event.type, event)));
      const beat = setInterval(() => void response.write(": keep-alive\n\n"), 15_000);
      beat.unref();
      response.on("close", () => {
        clearInterval(beat);
        unsubscribe();
        open.delete(response);
      });
      return;
    }

    if (path === "/api/generate" && method === "POST") {
      const body = parseGenerate(await readJson(request));
      if (body.prompt.length > maxPrompt) throw new RequestError(413, "PROMPT_TOO_LARGE", `the prompt is over ${maxPrompt} characters`);
      if (body.poll) {
        const { turn, finished } = startTurn(body, () => undefined);
        if (turn.streamId === null) {
          // A cap (429) or the first commit's own error (not applied / unconfirmed), thrown here as it is.
          await finished;
          throw new DurabilityError("the turn could not be started");
        }
        void finished.catch(() => undefined);
        watch(turn);
        return json(response, 200, { streamId: turn.streamId } satisfies GeneratePollStart);
      }
      let started = false;
      const { turn, finished } = startTurn(body, (event, of) => {
        if (!started) {
          started = true;
          of.attached = true;
          startSse(response);
          open.add(response);
        }
        if (!response.writableEnded && !response.destroyed) response.write(sseEvent(event.type, event));
      });
      // The response was closed before the turn ended. That is NOT a cancel (Stop is the
      // cancel endpoint): the reader may be switching to polls of the same stream id, so
      // the turn goes on for a grace time and is cancelled as abandoned if no poll comes.
      response.on("close", () => {
        open.delete(response);
        turn.attached = false;
        if (turn.streamId === null) return void turn.abort.abort();
        if (!turn.ended) watch(turn, graceMs);
      });
      // Detached from the request: the turn's life is its own from here on.
      await finished.catch((error: unknown) => {
        if (turn.streamId === null) throw error;
      });
      if (!response.writableEnded && !response.destroyed) response.end();
      return;
    }

    if (path === "/api/chat/messages" && method === "GET") return json(response, 200, { messages: app.messages(queryScope(url.searchParams)) } satisfies ChatMessagesResponse);

    if (path === "/api/chat/send" && method === "POST") {
      const body = parseChatSend(await readJson(request));
      if (body.text.length > maxPrompt) throw new RequestError(413, "PROMPT_TOO_LARGE", `the message is over ${maxPrompt} characters`);
      // A halted host confirms no write, a resend neither: the messages memory holds may be
      // the ones of the very commit that could not be confirmed. (Reads stay what they are:
      // GET /api/chat/messages shows what the file under its name holds and promises
      // nothing about a send; a "duplicate: true" here would be that promise.)
      app.refuseWhenHalted();
      const answer = (duplicate: boolean) => {
        const known = app.chatFind(body.scopeId, body.actorId, body.clientMessageId);
        if (!known) return null;
        // A clientMessageId stands for the whole intent it was first sent with: the text,
        // the interface it was about (or none) and the delivery. Anything else under the
        // same id is not the same message: refused, and never a new turn.
        if (known.user.text !== body.text) throw new RequestError(409, "ID_REUSED", "this clientMessageId was used for another message");
        if ((known.user.targetMessageId ?? null) !== (body.target?.messageId ?? null)) throw new RequestError(409, "ID_REUSED", "this clientMessageId was used for a message about another interface (or about none)");
        if (known.agent.delivery !== (body.delivery ?? "stream")) throw new RequestError(409, "ID_REUSED", "this clientMessageId was used with another delivery");
        return { userMessage: known.user, agentMessage: known.agent, duplicate } satisfies ChatSendResponse;
      };
      // A resend (the first answer was lost): the messages it made then; no second turn, no cap spent.
      const before = answer(true);
      if (before) return json(response, 200, before);
      // The host resolves the target: a message of THIS channel that has an interface, or the send is refused.
      if (body.target && !app.chatInterface(body.scopeId, body.target.messageId)) throw new RequestError(404, "NOT_FOUND", "target: no message with an interface has this id in this channel");
      const { turn, finished } = startTurn({ viewerId: body.viewerId, actorId: body.actorId, prompt: body.text }, () => undefined, { scopeId: body.scopeId, clientMessageId: body.clientMessageId, delivery: body.delivery ?? "stream", ...(body.target ? { target: body.target } : {}) });
      if (turn.streamId === null) {
        // Thrown here, as it is: a cap (429) before any message was made; the first commit
        // "not applied" (DURABILITY_FAILED) or unconfirmed (RESULT_UNCONFIRMED: the file may
        // hold the two messages; app.ts, generate). Never "not sent" for what may be there.
        await finished;
        throw new DurabilityError("the message could not be saved; it was not sent");
      }
      void finished.catch(() => undefined);
      const made = answer(false);
      if (!made) throw new DurabilityError("the message could not be saved; it was not sent");
      return json(response, 200, made);
    }

    const stream = /^\/api\/generate\/([A-Za-z0-9_-]{1,64})(\/cancel)?$/.exec(path);
    if (stream && stream[2] === undefined && method === "GET") {
      const turn = turns.get(stream[1]!);
      if (!turn) throw new RequestError(404, "NOT_FOUND", "no stream has this id (it was never one, or it ended and was dropped)");
      const log = turn.log;
      const after = cursor(url.searchParams) ?? 0;
      if (after > log.head) throw new RequestError(400, "INVALID_REQUEST", `after is ${after}; the stream has ${log.head} events`);
      turn.polls++;
      clearTimeout(turn.timer);
      try {
        if (after === log.head && !turn.ended) await hold(response, log);
      } finally {
        turn.polls--;
        watch(turn);
      }
      if (response.destroyed) return;
      // One synchronous read: the events (or the resync), `next` and `ended` are of the same moment.
      const read = log.read(after);
      if (read.resync) return json(response, 200, { events: [], next: read.next, ended: turn.ended, resync: resyncOf(turn) } satisfies GeneratePollResponse);
      return json(response, 200, { events: read.events.map((entry) => entry.event), next: read.next, ended: turn.ended } satisfies GeneratePollResponse);
    }
    if (stream && stream[2] !== undefined && method === "POST") {
      const turn = turns.get(stream[1]!);
      if (!turn) throw new RequestError(404, "NOT_FOUND", "no running or kept stream has this id");
      if (turn.ended) return json(response, 200, { cancelled: false });
      turn.reason ??= "stop";
      turn.abort.abort();
      return json(response, 200, { cancelled: true });
    }

    throw new RequestError(404, "NOT_FOUND", "no such path");
  }

  /** A failure as the three things a client is told. */
  const failureOf = (error: unknown): [status: number, code: string, message: string] =>
    error instanceof RequestError
      ? [error.status, error.code, error.message]
      : error instanceof CapError
        ? [429, "LIMIT_EXCEEDED", error.message]
        : error instanceof UnconfirmedError
          ? // Written, renamed, not confirmed durable: neither applied-for-sure nor refused.
            [503, "RESULT_UNCONFIRMED", error.message]
          : error instanceof HaltedError
            ? [503, "NOT_READY", error.message]
            : error instanceof DurabilityError
              ? [503, "DURABILITY_FAILED", error.message]
          : [500, "INTERNAL", "the server failed to handle the request"];

  // ---- the WebSocket transport ---------------------------------------------------------------
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_BODY_BYTES, perMessageDeflate: false });
  const serveSocket = (ws: WebSocket): void => {
    sockets.add(ws);
    let authed = false;
    let answered = true;
    /** Stops the scope subscription of this socket. */
    let unsubscribe: (() => void) | null = null;
    /** id -> stops this socket's reading of a generate stream. */
    const reading = new Map<string, () => void>();
    const send = (frame: WsServerFrame): boolean => {
      if (ws.readyState !== ws.OPEN) return false;
      // Backpressure: what the socket has not written yet is bounded. A reader that falls
      // further behind is dropped whole; it comes back and resumes from its number.
      if (ws.bufferedAmount > wsMaxBuffered) {
        ws.terminate();
        return false;
      }
      ws.send(JSON.stringify(frame));
      return true;
    };
    const authTimer = setTimeout(() => ws.close(WS_CLOSE.unauthorized, "no auth frame in time"), wsAuthMs);
    const beat = setInterval(() => {
      if (!answered) return ws.terminate();
      answered = false;
      ws.ping();
      if (authed) send({ type: "beat" });
    }, wsHeartbeatMs);
    beat.unref();
    ws.on("pong", () => void (answered = true));
    ws.on("error", () => ws.terminate());
    ws.on("close", () => {
      clearTimeout(authTimer);
      clearInterval(beat);
      unsubscribe?.();
      for (const stop of [...reading.values()]) stop();
      sockets.delete(ws);
    });

    const subscribe = (scopeId: string, after: number | undefined) => {
      unsubscribe?.();
      const log = app.pollLog(scopeId);
      let stopped = false;
      let waiting: () => void = () => undefined;
      let position = 0;
      /** The greeting of a fresh connect, as of the log's present number. */
      const greet = (resync: boolean) => {
        const fresh = app.pollConnect(scopeId);
        position = fresh.next;
        send({ type: "subscribed", scopeId, resync, events: fresh.events.map(({ seq: _seq, ...event }) => event as never), next: position });
      };
      const pump = () => {
        if (stopped) return;
        const read = log.read(position);
        // The reader fell out of the ring (it cannot, while it is pumped at every append; a number of another log can).
        if (read.resync) greet(true);
        else {
          for (const entry of read.events) if (!send({ type: "event", seq: entry.seq, event: entry.event })) return;
          position = read.next;
        }
        waiting = log.onAppend(pump);
      };
      unsubscribe = () => {
        stopped = true;
        waiting();
      };
      if (after === undefined) greet(false);
      else {
        const read = log.read(after);
        if (read.resync) greet(true);
        else {
          position = after;
          send({ type: "subscribed", scopeId, resync: false, events: [], next: after });
        }
      }
      pump();
    };

    /** This socket reads `turn`'s log from position `after` to its terminal event. */
    const attach = (id: string, turn: Turn, after: number) => {
      reading.get(id)?.();
      let position = after;
      let waiting: () => void = () => undefined;
      let on = true;
      turn.sockets++;
      clearTimeout(turn.timer);
      const detach = () => {
        if (!on) return;
        on = false;
        waiting();
        reading.delete(id);
        turn.sockets--;
        // As a streamed response that closed: not a cancel; the turn waits a grace time for another reader.
        watch(turn, turn.ended ? undefined : graceMs);
      };
      reading.set(id, detach);
      const pump = () => {
        if (!on) return;
        const read = turn.log.read(position);
        if (read.resync) send({ type: "generate-resync", id, n: read.next, resync: resyncOf(turn) });
        else for (const entry of read.events) if (!send({ type: "generate", id, n: entry.seq, event: entry.event })) return;
        position = read.next;
        if (turn.ended && position >= turn.log.head) return detach();
        waiting = turn.log.onAppend(pump);
      };
      pump();
    };
    const refuse = (id: string, error: unknown) => {
      const [status, code, message] = failureOf(error);
      send({ type: "generate-error", id, status, code, message });
    };

    const take = (frame: WsClientFrame) => {
      if (frame.type === "pong") return;
      if (frame.type === "subscribe") {
        parseViewer(frame.viewerId);
        if (typeof frame.scopeId !== "string" || !frame.scopeId || frame.scopeId.length > MAX_ID_CHARS) throw new RequestError(400, "INVALID_REQUEST", "scopeId is required");
        if (frame.after !== undefined && (!Number.isSafeInteger(frame.after) || frame.after < 0)) throw new RequestError(400, "INVALID_REQUEST", "after must be a sequence number");
        return subscribe(frame.scopeId, frame.after);
      }
      if (frame.type !== "generate" && frame.type !== "generate-resume") throw new RequestError(400, "INVALID_REQUEST", "unknown frame type");
      const id = frame.id;
      if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw new RequestError(400, "INVALID_REQUEST", "a generate frame needs an id");
      try {
        if (frame.type === "generate-resume") {
          const turn = typeof frame.streamId === "string" ? turns.get(frame.streamId) : undefined;
          if (!turn) throw new RequestError(404, "NOT_FOUND", "no stream has this id (it was never one, or it ended and was dropped)");
          if (!Number.isSafeInteger(frame.after) || frame.after < 0 || frame.after > turn.log.head) throw new RequestError(400, "INVALID_REQUEST", `after is not a position of the stream (it has ${turn.log.head} events)`);
          return attach(id, turn, frame.after);
        }
        const body = parseGenerate(frame.body);
        if (body.prompt.length > maxPrompt) throw new RequestError(413, "PROMPT_TOO_LARGE", `the prompt is over ${maxPrompt} characters`);
        const { turn, finished } = startTurn(body, () => undefined);
        if (turn.streamId === null) {
          // A cap (429), as on the other transports; else the turn could not even be recorded.
          return void finished.then(() => refuse(id, new DurabilityError("the turn could not be started")), (error: unknown) => refuse(id, error));
        }
        void finished.catch(() => undefined);
        attach(id, turn, 0);
      } catch (error) {
        refuse(id, error);
      }
    };

    ws.on("message", (data, binary) => {
      answered = true;
      let frame: WsClientFrame;
      try {
        if (binary) throw new Error("binary");
        frame = JSON.parse(String(data)) as WsClientFrame;
        if (!isRecord(frame)) throw new Error("not an object");
      } catch {
        return ws.close(WS_CLOSE.protocol, "frames are JSON text");
      }
      if (!authed) {
        // The first frame is the token, and nothing is done for a socket without it.
        if (frame.type !== "auth" || !equalSecret(frame.token, accessToken)) {
          send({ type: "error", code: "UNAUTHORIZED", message: "the demo access token is missing or wrong (open the page with the #token=... the server printed)" });
          return ws.close(WS_CLOSE.unauthorized, "unauthorized");
        }
        authed = true;
        clearTimeout(authTimer);
        return void send({ type: "ready" });
      }
      try {
        take(frame);
      } catch (error) {
        const [status, code, message] = failureOf(error);
        if (status === 500) options.log?.(`500 ws ${String(frame.type).slice(0, 30)}: ${error instanceof Error ? error.name : "error"}`);
        send({ type: "error", code, message });
      }
    });
  };

  const server: Server = createServer((request, response) => {
    route(request, response).catch((error: unknown) => {
      const [status, code, message] = failureOf(error);
      if (status === 500) options.log?.(`500 ${request.method ?? ""} ${(request.url ?? "").split("?")[0]}: ${error instanceof Error ? error.name : "error"}`);
      if (response.headersSent) response.end();
      else json(response, status, { error: { code, message } } satisfies ErrorBody);
    });
  });

  server.on("upgrade", (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    const refuse = (status: number, text: string) => {
      socket.end(`HTTP/1.1 ${status} ${text}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`);
    };
    socket.on("error", () => socket.destroy());
    // The same rule as every HTTP route, before anything else: Host and Origin (a browser always sends Origin here).
    if (!allowedRequest(request)) return refuse(403, "Forbidden");
    if ((request.url ?? "").split("?")[0] !== "/api/ws") return refuse(404, "Not Found");
    (socket as { setNoDelay?: (on: boolean) => void }).setNoDelay?.(true);
    wss.handleUpgrade(request, socket, head, serveSocket);
  });

  const stop = () =>
    new Promise<void>((resolve) => {
      for (const turn of turns.values()) clearTimeout(turn.timer);
      turns.clear();
      for (const ws of sockets) ws.terminate();
      wss.close();
      for (const response of open) response.destroy();
      server.close(() => resolve());
      server.closeAllConnections();
    });

  return {
    app,
    get notReady() {
      return app.halted;
    },
    accessToken,
    url: () => address,
    listen: (port = 0) =>
      new Promise((resolve, reject) => {
        server.once("error", reject);
        // Loopback only, always: there is no option for another address.
        server.listen(port, "127.0.0.1", () => {
          const bound = (server.address() as AddressInfo).port;
          address = `http://127.0.0.1:${bound}`;
          app.recover();
          resolve({ port: bound, url: address });
        });
      }),
    async close() {
      await app.idle();
      app.kill();
      await stop();
    },
    async kill() {
      app.kill();
      await stop();
    },
  };
}
