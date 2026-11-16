/**
 * The page's connection to demo-server: the access token, JSON requests, and ONE event
 * stream per page for the scope (snapshots of its surfaces, the agent's turns).
 *
 * The token comes from the URL fragment (#token=...) the server printed, stays there (so a reload
 * still has it) and is nowhere else: not in storage, not in a cookie. It is sent as a header; it
 * is not a model credential and the page never sees one.
 *
 * THREE TRANSPORTS for what the server pushes (the scope's events, a generate turn's text):
 *   - "ws": one WebSocket (GET /api/ws, upgraded). The token is its first frame, never in
 *     its URL. A Cloudflare quick tunnel passes WebSockets, so this is what a page behind
 *     one uses, and every text delta arrives in its own frame;
 *   - "stream": a response body read as it arrives (SSE over fetch);
 *   - "poll": long polls, each a response that ENDS, for a page that reaches the server
 *     through something that passes neither (a streamed body is held back until its end:
 *     seen with a Cloudflare quick tunnel, where the page stayed on "Connecting..." for ever).
 * Chosen in that order (TransportChooser): WebSocket first; when it has not opened,
 * authenticated and delivered the greeting within 3 s, a streamed fetch; when that has not
 * delivered its `hello` within 4 s, long polls. `&transport=ws|stream|poll` in the URL
 * fragment forces one. All three hand the same events to the same handlers, and "ws" and
 * "poll" read the same numbered logs, so a reader that changes transport, or whose socket
 * dropped, goes on after the number it had: nothing twice, nothing skipped, no second run.
 */
import { readSse } from "../../demo-server/src/sse";
import type { ErrorBody, EventsPollResponse, GenerateEvent, GeneratePollResponse, GeneratePollStart, ServerEvent, StatePush, WsClientFrame, WsServerFrame } from "../../demo-server/src/wire";
import { surfaceKey } from "../../demo-server/src/wire";
import { trace } from "./trace";

function readToken(): string | null {
  if (typeof window === "undefined") return null;
  // Left in the fragment: a reload finds it again. A fragment is not sent to any server.
  return /(?:^#|&)token=([0-9a-f]{16,128})/.exec(window.location.hash)?.[1] ?? null;
}

export type Transport = "ws" | "stream" | "poll";
export const TRANSPORT_ORDER: readonly Transport[] = ["ws", "stream", "poll"];

/** The transport the URL fragment forces (`&transport=ws|stream|poll`), or null. */
export function forcedTransport(hash: string): Transport | null {
  return (/(?:^#|&)transport=(ws|stream|poll)(?:&|$)/.exec(hash)?.[1] as Transport | undefined) ?? null;
}

/**
 * Which transport the next connect uses. Pure: the connection tells it how each attempt
 * ended.
 *   - nothing forced: "ws" first. An attempt that did not get its greeting in time
 *     ("no-hello": the socket did not open, authenticate and greet within its 3 s, or a
 *     streamed connect was late with its `hello`) moves on to the next one at once: ws ->
 *     stream -> poll. The first one that greets is settled on.
 *   - a settled transport that is lost is tried again, twice; then the choice starts over
 *     from "ws" (the server may be another one, or the way to it).
 *   - an attempt that fails before anything was settled ("lost": nothing answered at all)
 *     starts over from "ws" after a pause.
 *   - a forced transport is the only one, always.
 */
export class TransportChooser {
  current: Transport;
  private settled = false;
  private failures = 0;
  constructor(private readonly forced: Transport | null = null) {
    this.current = forced ?? "ws";
  }
  /** The current transport delivered its greeting. */
  greeted(): void {
    this.settled = true;
    this.failures = 0;
  }
  /** The attempt on the current transport ended. `pause`: wait before the next one. */
  failed(how: "no-hello" | "lost"): { pause: boolean } {
    if (this.forced) return { pause: true };
    if (this.settled) {
      if (++this.failures <= 2) return { pause: true };
    } else if (how === "no-hello") {
      const next = TRANSPORT_ORDER[TRANSPORT_ORDER.indexOf(this.current) + 1];
      if (next) {
        this.current = next;
        return { pause: false };
      }
    }
    this.settled = false;
    this.failures = 0;
    this.current = "ws";
    return { pause: true };
  }
}

/** The minimum of a WebSocket this file uses (the browser's, or node's in a test). */
interface Socket {
  readyState: number;
  send(data: string): void;
  close(code?: number): void;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
}

export interface ConnectionOptions {
  /** Forces one transport. Default: what the URL fragment forces (`&transport=...`), else none (see TransportChooser). */
  transport?: Transport;
  /** How long a streaming connect may take to deliver `hello` before the page polls instead. Default 4000 ms. */
  helloTimeoutMs?: number;
  /** How long a WebSocket may take to open, authenticate and deliver the greeting before the page uses a streamed fetch instead. Default 3000 ms. */
  wsTimeoutMs?: number;
  /** A WebSocket that received nothing for this long (the server sends a beat every 20 s) is taken for dead. Default 50000 ms. */
  wsIdleMs?: number;
  /** Tests: the address of the WebSocket endpoint, when it is not the one `base` implies (a proxy that refuses upgrades). */
  webSocketUrl?: string;
}

/** A long poll that got no answer in this time is given up and asked again (the server holds one for about 20 s). */
const POLL_TIMEOUT_MS = 45_000;
/** Failed polls of one generate stream in a row before the run fails. */
const POLL_RETRIES = 4;
const pauseFor = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * WHY the server does not accept this page, as far as ONE answer says it:
 *   - "authentication": it does not know who the page is (401: the access token is missing or wrong);
 *   - "authorization": it knows the page and does not permit it. demo-server has no such
 *     answer today (it has one token and no permissions), so nothing here produces it: the
 *     word is part of the contract the pane speaks by, for a server that has;
 *   - "host-policy": the host's own rule about where a page may call it from (demo-server's
 *     403 FORBIDDEN_ORIGIN: only this machine's loopback);
 *   - "unknown": refused, and the answer does not say what kind of refusal it is.
 */
export type AccessCause = "authentication" | "authorization" | "host-policy" | "unknown";
/**
 * The cause one refusal carries, by its VERIFIED meaning: the status, and for a 403 the
 * server's own code in its JSON error body. A 403 whose body is not this server's, has no
 * code, or has a code that is not known to mean one of the causes says only "refused":
 * unknown. (A 403 is not "no permission" by itself: demo-server's only 403 is its origin rule.)
 */
export function accessCauseOf(status: number, code: string | undefined): AccessCause {
  if (status === 401) return "authentication";
  if (status === 403 && code === "FORBIDDEN_ORIGIN") return "host-policy";
  return "unknown";
}

/** GET /api/health as demo-server answers it: ready (`ok` and its provider), or not ready with its code and reason. */
function isHealthAnswer(answer: unknown): boolean {
  if (typeof answer !== "object" || answer === null) return false;
  const health = answer as { ok?: unknown; provider?: unknown; notReady?: unknown };
  if (health.ok === true && typeof health.provider === "string") return true;
  const notReady = health.notReady as { code?: unknown; reason?: unknown } | null | undefined;
  return health.ok === false && typeof notReady === "object" && notReady !== null && typeof notReady.code === "string" && typeof notReady.reason === "string";
}

/** A failure the page can show: the server's own message, or that it was not reached. */
export class ServerError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

/** ServerError.code of a request whose log was replaced while it was out (ServerConnection.logEpoch). */
export const LOG_REPLACED = "LOG_REPLACED";

export type ConnectionStatus = "no-token" | "connecting" | "live" | "unreachable";

export class ServerConnection {
  /** `base`: "" in the page (its own origin, proxied to the server); a URL in a test. */
  constructor(private readonly base = "", readonly token: string | null = readToken(), private readonly options: ConnectionOptions = {}) {
    this.chooser = new TransportChooser(options.transport ?? (typeof window === "undefined" ? null : forcedTransport(window.location.hash)));
    this.mode = this.chooser.current;
    this.helloTimeoutMs = options.helloTimeoutMs ?? 4000;
    this.wsTimeoutMs = options.wsTimeoutMs ?? 3000;
  }
  private readonly chooser: TransportChooser;
  private mode: Transport;
  private readonly helloTimeoutMs: number;
  private readonly wsTimeoutMs: number;
  /** The WebSocket that is open, authenticated and subscribed, if there is one. */
  private socket: Socket | null = null;
  private readonly socketWaiters = new Set<(socket: Socket | null) => void>();
  private readonly socketLost = new Map<Socket, Set<() => void>>();
  /** Generate streams read over the socket, by the id this page gave them. */
  private readonly wsStreams = new Map<string, (frame: WsServerFrame) => void>();
  private wsStreamSeq = 0;
  /** connect() is running. */
  private connecting = false;

  private wsUrl(): string {
    if (this.options.webSocketUrl) return this.options.webSocketUrl;
    const base = this.base || (typeof window === "undefined" ? "" : window.location.origin);
    // No token here: a URL ends up in logs. It is the socket's first frame.
    return `${base.replace(/^http/, "ws")}/api/ws`;
  }
  private setSocket(socket: Socket | null): void {
    const old = this.socket;
    this.socket = socket;
    if (old && old !== socket) {
      for (const lost of [...(this.socketLost.get(old) ?? [])]) lost();
      this.socketLost.delete(old);
    }
    if (socket) for (const waiter of [...this.socketWaiters]) waiter(socket);
  }
  /** The usable socket: now, or as soon as there is one within `ms`; else null. */
  private waitSocket(ms: number, signal: AbortSignal): Promise<Socket | null> {
    // Nobody is making one (connect() was not called): there is nothing to wait for.
    if (this.socket || this.mode !== "ws" || !this.connecting) return Promise.resolve(this.socket);
    return new Promise((resolve) => {
      const done = (socket: Socket | null) => {
        clearTimeout(timer);
        this.socketWaiters.delete(done);
        signal.removeEventListener("abort", abort);
        resolve(socket);
      };
      const abort = () => done(null);
      const timer = setTimeout(abort, ms);
      this.socketWaiters.add(done);
      signal.addEventListener("abort", abort, { once: true });
    });
  }
  private readonly transportListeners = new Set<(transport: Transport) => void>();
  private readonly pushListeners = new Map<string, Set<(push: StatePush) => void>>();
  /** The newest snapshot seen per surface, for a pane that subscribes later. Of ONE log
   *  (`logId`): emptied when the server's log turns out to be another one. */
  private readonly latest = new Map<string, StatePush>();
  /** The identity of the server's durable log, as its `hello` / `messages` last said. */
  private logId: string | null = null;
  /** Grows each time the log was replaced by another one. */
  private generation = 0;

  /**
   * How many times this connection saw the server's log replaced by another one (a server
   * started on another, e.g. empty, data directory: its ids start again, so `ui-1` there
   * is not the `ui-1` held here). At that moment, before the event that said so is handed
   * on: the snapshots kept for late subscribers are dropped (an old revision 5 is neither
   * given to a new pane nor allowed to outrank the new log's revision 1), and every
   * `request` that was out is answered with ServerError 409 LOG_REPLACED instead of its
   * result, whichever server produced it. A pane reads this when it is made and stops for
   * good once it differs (hostAdapter).
   */
  get logEpoch(): number {
    return this.generation;
  }
  /** Counts the attempts of `connect` (each socket, each streamed connect, each run of
   *  long polls is one). */
  private attempts = 0;
  /**
   * The connection attempt that is current: 1, 2, 3... Every event `connect` hands on
   * comes with the number of the attempt that brought it, so a reader can tell what an
   * OLD connection said from what the present one says. This is not the log's identity
   * (`logEpoch`): a server restarted on the same data keeps its log, and is still another
   * connection, with its own word on whether it is ready (durability.ts).
   */
  get connectionGeneration(): number {
    return this.attempts;
  }
  private sawLog(logId: string): void {
    if (this.logId !== null && this.logId !== logId) {
      this.generation++;
      this.latest.clear();
    }
    this.logId = logId;
  }

  /** The transport in use (or being tried) now. */
  get transport(): Transport {
    return this.mode;
  }
  /** Told when the page changes its transport. */
  onTransport(listener: (transport: Transport) => void): () => void {
    this.transportListeners.add(listener);
    return () => void this.transportListeners.delete(listener);
  }
  private use(transport: Transport): void {
    if (this.mode === transport) return;
    this.mode = transport;
    for (const listener of [...this.transportListeners]) listener(transport);
  }

  headers(): Record<string, string> {
    return { "content-type": "application/json", "x-sprout-token": this.token ?? "" };
  }

  // ---- access ---------------------------------------------------------------------------------
  private refused = false;
  /** Why, as the refusal that stands said it (see AccessCause). null: not refused. */
  private cause: AccessCause | null = null;
  private readonly accessListeners = new Set<(refused: boolean, cause: AccessCause | null) => void>();
  /** The event loops of `connect` that stopped because access was refused: how to start each again. */
  private readonly stalled = new Set<() => void>();
  /**
   * The server refuses this page's access token (a 401 or 403 on a request, on the event
   * stream or on the socket's first frame): for example a server started again with
   * another token. That is a fact about THIS PAGE'S ACCESS, not about any request made
   * before: what was sent earlier and not answered is not thereby refused, failed or lost.
   *
   * ORDER. The refusal has its own clock (`accessClock`), apart from the log's generation:
   * a server started again on the same log keeps the logId, so that cannot tell an answer
   * of the server before from one of the server now. Everything that asks the server
   * notes the clock when it STARTS (`accessStamp`). The refusal ends only by the server's
   * word given to something that was started AFTER the refusal was heard, and whose body
   * was read and is what it should be: a health answer to `probeAccess`, or the `hello`
   * of a connection attempt. An answer to a request that was started before the refusal
   * (and arrives after it) still settles THAT request, and says nothing about access now.
   * Likewise a refusal given to something started before access was last restored is late
   * and is not taken. No other answer restores access: not a 200 of some request, not a
   * 200 whose body is not a health answer. The event loop, which stops when access is
   * refused, is started again when it ends.
   */
  get accessRefused(): boolean {
    return this.refused;
  }
  /**
   * WHY the page is refused: the cause of the refusal that stands now (the last one taken),
   * read from THAT answer and from nothing before it. It is not a history: a 401 seen once
   * does not make a later refusal "authentication". null: the page is not refused.
   */
  get accessCause(): AccessCause | null {
    return this.cause;
  }
  /** Told each time a refusal is taken whose cause differs from the one that stood, and when access is restored (`cause` null). */
  onAccess(listener: (refused: boolean, cause: AccessCause | null) => void): () => void {
    this.accessListeners.add(listener);
    return () => void this.accessListeners.delete(listener);
  }
  /** Counts the words about access that were taken (a refusal, a restoration). */
  private accessClock = 0;
  /** The clock when the last refusal / the last restoration was taken. */
  private refusedAt = 0;
  private restoredAt = 0;
  /** To be noted when a request, a probe or a connection attempt STARTS. */
  private accessStamp(): number {
    return this.accessClock;
  }
  /** The clock when each connection attempt (for polls: its present poll) started. */
  private readonly attemptStamps = new Map<number, number>();
  private attempt(): number {
    const generation = (this.attempts += 1);
    this.attemptStamps.set(generation, this.accessStamp());
    this.attemptStamps.delete(generation - 8);
    return generation;
  }
  /**
   * The server refused something that was started at `stamp`, for `cause`. Late (started
   * before the last restoration, or before a refusal that was taken since): not taken, and
   * its cause with it. The cause belongs to the refusal it came with: it is set here and
   * nowhere else, and it goes when access is restored.
   */
  private refuse(stamp: number, cause: AccessCause): number | null {
    if (stamp < this.restoredAt) return null;
    // Started before the refusal that stands: an older answer. It cannot change why the page is refused NOW.
    if (this.refused && stamp < this.refusedAt) return null;
    // Every refusal is news, also while refused: what was started before it cannot restore access.
    this.refusedAt = ++this.accessClock;
    this.setAccess(true, cause);
    return this.refusedAt;
  }
  /**
   * A refusal is taken when its STATUS arrives (the page is paused from then: a body that
   * is slow, or never ends, must not let later requests leave), with what the status alone
   * says: 401 is "authentication", a 403 is "unknown" until its body says more. When the
   * body has been read, the cause of THAT refusal is made precise here. `refusal`: its
   * identity (what `refuse` returned). If it no longer stands (access was restored since,
   * or a later refusal was taken), the body is late and changes nothing.
   */
  private refine(refusal: number | null, cause: AccessCause): void {
    if (refusal === null || !this.refused || this.refusedAt !== refusal) return;
    this.setAccess(true, cause);
  }
  /** The server accepted, with a body that was read and is right, something that was started at `stamp`. Started before the last refusal: not taken. */
  private restore(stamp: number | undefined): void {
    if (!this.refused || stamp === undefined || stamp < this.refusedAt) return;
    this.restoredAt = ++this.accessClock;
    this.setAccess(false, null);
  }
  private setAccess(refused: boolean, cause: AccessCause | null): void {
    if (this.refused === refused && this.cause === cause) return;
    this.refused = refused;
    this.cause = cause;
    for (const listener of [...this.accessListeners]) listener(refused, cause);
    if (refused) return;
    const again = [...this.stalled];
    this.stalled.clear();
    for (const start of again) start();
  }
  /**
   * Asks the server whether it accepts this page (GET /api/health). true: it gave a health
   * answer (ready, or 503 "not ready" with its reason: it accepts the page and takes no
   * changes) and no refusal was heard since this probe started. Only then is access
   * restored; an answer that is not a health answer restores nothing.
   */
  async probeAccess(): Promise<boolean> {
    const stamp = this.accessStamp();
    try {
      const answer = await this.request<unknown>("GET", "/api/health", undefined, [200, 503]);
      if (!isHealthAnswer(answer)) return false;
      this.restore(stamp);
      return !this.refused;
    } catch {
      return false;
    }
  }

  private async fail(response: Response): Promise<never> {
    const body = (await response.json().catch(() => null)) as ErrorBody | null;
    throw new ServerError(response.status, body?.error?.code ?? "HTTP", body?.error?.message ?? `the server answered ${response.status}`);
  }

  /** A JSON request. `okStatuses`: statuses whose body is an answer, not an error. */
  async request<T>(method: "GET" | "POST", path: string, body?: unknown, okStatuses: readonly number[] = [200]): Promise<T> {
    // A request belongs to the log it was started under: when that log was replaced while
    // it was out, its result (an answer, a refusal, no answer) is not handed on. See logEpoch.
    const generation = this.generation;
    const stamp = this.accessStamp();
    const current = () => {
      if (generation !== this.generation) throw new ServerError(409, LOG_REPLACED, "the server was started again with another log while this request was out; its answer was not used");
    };
    let response: Response;
    try {
      response = await fetch(this.base + path, { method, headers: this.headers(), ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    } catch {
      current();
      throw new ServerError(0, "UNREACHABLE", "the demo server could not be reached");
    }
    current();
    // The server does not accept this page (see accessRefused): taken NOW, by the status,
    // before the body (see `refine`). That it DOES accept the page is never read from an
    // answer here: this request may have been started long before a refusal.
    const refusal = response.status === 401 || response.status === 403 ? this.refuse(stamp, accessCauseOf(response.status, undefined)) : null;
    if (!okStatuses.includes(response.status)) {
      try {
        return await this.fail(response);
      } catch (error) {
        // The body is read. An answer of a log that was replaced meanwhile changes NOTHING
        // (checked before anything is touched); otherwise its code says what kind of refusal
        // this one was, if it is still the one that stands.
        if (generation === this.generation && error instanceof ServerError) this.refine(refusal, accessCauseOf(response.status, error.code));
        throw error;
      } finally {
        current();
      }
    }
    const answer = (await response.json()) as T;
    current();
    return answer;
  }

  /** A streamed POST (SSE). Resolves when the response ended; throws ServerError before any event. */
  async stream(path: string, body: unknown, signal: AbortSignal, onEvent: (event: unknown) => void): Promise<void> {
    let response: Response;
    try {
      response = await fetch(this.base + path, { method: "POST", headers: this.headers(), body: JSON.stringify(body), signal });
    } catch {
      throw new ServerError(0, "UNREACHABLE", "the demo server could not be reached");
    }
    if (response.status !== 200 || !response.body) return this.fail(response);
    await readSse(response.body, (message) => void onEvent(JSON.parse(message.data)));
  }

  /**
   * A generate turn's events. Both transports hand `onEvent` the server's GenerateEvents
   * of ONE stream id; the caller places text segments by their own seq / offset, so one
   * that arrives again (a poll asked twice, a poll that overlaps the streamed response)
   * is its no-op.
   *
   * Changing the transport never starts a second run: a streamed response or a socket
   * that ends or breaks before the stream's terminal event is continued on the SAME stream
   * id from the position reached (`options.resume`, default true): over the next socket
   * when one is there within 3 s (`generate-resume`), else by polls. When the
   * server's log no longer holds that position the answer is a `resync` (the whole answer
   * so far and the stream's state), handed on as `{ type: "resync", ... }`.
   *
   * Resolves when the stream's terminal event was delivered (or the signal aborted);
   * throws ServerError when it was refused or lost. Aborting `signal` is Stop: it posts
   * the cancel endpoint for the stream id (both transports). Closing a streamed response
   * alone is not a cancel for the server.
   */
  async generate(body: Record<string, unknown>, signal: AbortSignal, onEvent: (event: unknown) => void, options: { resume?: boolean } = {}): Promise<void> {
    let streamId: string | null = null;
    let position = 0;
    let ended = false;
    let stopped = false;
    const stop = () => {
      if (stopped || streamId === null) return;
      stopped = true;
      void fetch(`${this.base}/api/generate/${encodeURIComponent(streamId)}/cancel`, { method: "POST", headers: this.headers() }).catch(() => undefined);
    };
    const hand = (raw: unknown) => {
      const event = raw as GenerateEvent;
      position++;
      if (event.type === "start") {
        streamId = event.streamId;
        // Stop was pressed before the stream had a name.
        if (signal.aborted) stop();
      }
      if (event.type === "done" || event.type === "error" || event.type === "cancelled") ended = true;
      onEvent(event);
    };
    signal.addEventListener("abort", stop, { once: true });
    try {
      /** Reads the stream over `socket` until its terminal event, or until the socket is gone. */
      const overSocket = (socket: Socket, request: (id: string) => WsClientFrame) =>
        new Promise<void>((resolve, reject) => {
          // Gone since it was handed out: the caller looks for the next one.
          if (this.socket !== socket) return resolve();
          const id = `g${++this.wsStreamSeq}_${Math.random().toString(36).slice(2, 8)}`;
          const lost = this.socketLost.get(socket) ?? new Set<() => void>();
          this.socketLost.set(socket, lost);
          const end = (error?: unknown) => {
            this.wsStreams.delete(id);
            lost.delete(end);
            signal.removeEventListener("abort", onAbort);
            if (error) reject(error);
            else resolve();
          };
          const onAbort = () => end();
          lost.add(end);
          signal.addEventListener("abort", onAbort, { once: true });
          this.wsStreams.set(id, (frame) => {
            if (frame.type === "generate-error") return end(new ServerError(frame.status, frame.code, frame.message));
            if (frame.type === "generate-resync") {
              position = frame.n;
              onEvent({ type: "resync", ...frame.resync });
              if (frame.resync.state !== "running") ended = true;
            } else if (frame.type === "generate") {
              // Again (a resume that overlaps what arrived): a no-op here already.
              if (frame.n <= position) return;
              hand(frame.event);
            }
            if (ended) end();
          });
          try {
            socket.send(JSON.stringify(request(id)));
          } catch {
            end();
          }
        });
      const first = this.mode === "ws" ? await this.waitSocket(this.wsTimeoutMs, signal) : null;
      if (first) {
        await overSocket(first, (id) => ({ type: "generate", id, body }));
        if (ended || signal.aborted) return;
        // The socket went before the stream had a name: nothing to go on with.
        if (streamId === null) throw new ServerError(0, "UNREACHABLE", "the demo server could not be reached");
        if (options.resume === false) return;
        for (;;) {
          const next = await this.waitSocket(this.wsTimeoutMs, signal);
          if (!next || signal.aborted) break;
          const resumed: string = streamId;
          await overSocket(next, (id) => ({ type: "generate-resume", id, streamId: resumed, after: position }));
          if (ended || signal.aborted) return;
        }
        if (signal.aborted) return;
        // No socket came back: the same stream, by polls.
      } else if (this.mode !== "poll") {
        // The response is closed on abort, but only after the cancel was posted (above).
        const reader = new AbortController();
        const close = () => reader.abort();
        signal.addEventListener("abort", close, { once: true });
        let broken: unknown = null;
        try {
          await this.stream("/api/generate", body, reader.signal, hand);
        } catch (error) {
          // Refused before any event (a cap, the token): there is no stream to go on with.
          if (streamId === null) throw error;
          broken = error;
        } finally {
          signal.removeEventListener("abort", close);
        }
        if (ended || signal.aborted) return;
        if (streamId === null || options.resume === false) {
          if (broken) throw broken;
          return;
        }
        // The response ended without the terminal event: the same stream, by polls.
      } else {
        // Not aborted in flight: the turn may have started, and then it needs its id to be stopped.
        const started = await this.request<GeneratePollStart>("POST", "/api/generate", { ...body, poll: true });
        streamId = started.streamId;
        if (signal.aborted) return stop();
      }
      await this.pollStream(streamId, position, signal, (event) => {
        if ((event as { type?: string }).type === "resync") onEvent(event);
        else hand(event);
      });
    } finally {
      signal.removeEventListener("abort", stop);
    }
  }

  /** Polls a generate stream from position `after` to its terminal event. A `resync`
   *  answer is handed on as one `{ type: "resync", ... }` event. */
  async pollStream(streamId: string, after: number, signal: AbortSignal, onEvent: (event: unknown) => void): Promise<void> {
    const path = `/api/generate/${encodeURIComponent(streamId)}`;
    let failures = 0;
    while (!signal.aborted) {
      let answer: GeneratePollResponse;
      try {
        answer = await this.poll<GeneratePollResponse>(`${path}?after=${after}`, signal);
      } catch (error) {
        if (signal.aborted) return;
        // An answer of the server (the stream is gone, the token is wrong) is final; no answer is asked for again.
        if ((error instanceof ServerError && error.status !== 0) || ++failures > POLL_RETRIES) throw error;
        await pauseFor(Math.min(250 * 2 ** failures, 4000));
        continue;
      }
      failures = 0;
      if (signal.aborted) return;
      if (answer.resync) onEvent({ type: "resync", ...answer.resync });
      for (const event of answer.events) onEvent(event);
      after = answer.next;
      if (answer.ended) return;
    }
  }

  /** One long poll: a GET whose answer is JSON, given up after POLL_TIMEOUT_MS. */
  private async poll<T>(path: string, signal: AbortSignal): Promise<T> {
    const attempt = new AbortController();
    const abort = () => attempt.abort();
    signal.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(abort, POLL_TIMEOUT_MS);
    try {
      let response: Response;
      try {
        response = await fetch(this.base + path, { headers: this.headers(), signal: attempt.signal });
      } catch {
        throw new ServerError(0, "UNREACHABLE", "the demo server could not be reached");
      }
      if (response.status !== 200) return await this.fail(response);
      try {
        return (await response.json()) as T;
      } catch {
        throw new ServerError(0, "UNREACHABLE", "the demo server's answer was cut off");
      }
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
    }
  }

  /** Snapshots of one surface (full identity checked by the caller). The newest known one is delivered at once. */
  onPush(scopeId: string, surfaceId: string, listener: (push: StatePush) => void): () => void {
    const key = surfaceKey(scopeId, surfaceId);
    let set = this.pushListeners.get(key);
    if (!set) this.pushListeners.set(key, (set = new Set()));
    set.add(listener);
    const known = this.latest.get(key);
    if (known) listener(known);
    return () => void set.delete(listener);
  }

  /** The scope's events (stream or long poll), reconnecting with a growing pause. Returns how to stop. */
  connect(scopeId: string, viewerId: string, onEvent: (event: ServerEvent, generation: number) => void, onStatus: (status: ConnectionStatus, detail?: string) => void): () => void {
    if (!this.token) {
      onStatus("no-token");
      return () => undefined;
    }
    const controller = new AbortController();
    const query = `/api/events?scopeId=${encodeURIComponent(scopeId)}&viewerId=${encodeURIComponent(viewerId)}`;
    let pause = 500;
    let last: ConnectionStatus | null = null;
    const status = (next: ConnectionStatus, detail?: string) => {
      // Said once: falling back to polls is still the same "connecting".
      if (next === last && next !== "unreachable") return;
      last = next;
      onStatus(next, detail);
    };
    /** One event, whichever transport brought it. `generation`: the attempt that did (see `connectionGeneration`). */
    const take = (event: ServerEvent, generation: number) => {
      if (trace && event.type === "message-text") trace({ k: "recv", t: performance.timeOrigin + performance.now(), transport: this.mode, messageId: event.messageId, offset: event.offset, chars: event.text.length, at: event.at ?? null });
      // Before anything else of this event: what was held of another log goes (logEpoch).
      if ((event.type === "hello" || event.type === "messages") && event.logId !== undefined) this.sawLog(event.logId);
      if (event.type === "hello") {
        // The greeting of an attempt that was started after the refusal (an earlier attempt's says nothing about access now).
        this.restore(this.attemptStamps.get(generation));
        pause = 500;
        status("live");
      } else if (event.type === "snapshot") {
        const key = surfaceKey(event.identity.scopeId, event.identity.surfaceId);
        const known = this.latest.get(key);
        // Never an older snapshot over a newer one, whatever order they arrive in.
        if (!known || known.identity.surfaceGeneration !== event.identity.surfaceGeneration || event.revision > known.revision) this.latest.set(key, event);
        for (const listener of [...(this.pushListeners.get(key) ?? [])]) listener(event);
      }
      onEvent(event, generation);
    };
    /** false: asking again cannot help. */
    const refused = async (response: Response, generation: number): Promise<boolean> => {
      // As for a request: the refusal is taken by the status, at once; the body makes its cause precise when it has been read.
      const log = this.generation;
      const refusal = response.status === 401 || response.status === 403 ? this.refuse(this.attemptStamps.get(generation) ?? this.accessStamp(), accessCauseOf(response.status, undefined)) : null;
      const body = (await response.json().catch(() => null)) as ErrorBody | null;
      if (log === this.generation) this.refine(refusal, accessCauseOf(response.status, body?.error?.code));
      status("unreachable", body?.error?.message ?? `the server answered ${response.status}`);
      return response.status !== 401 && response.status !== 403;
    };

    /** The cursor of the scope's numbered log ("ws" and "poll" read the same one). It
     *  outlives a failure: the next socket or poll resumes after it. null: a fresh connect. */
    let cursor: number | null = null;

    /** One WebSocket, to its end. "no-hello": it did not open, authenticate and greet in time. */
    const wsOnce = (): Promise<"again" | "stop" | "no-hello"> =>
      new Promise((resolve) => {
        let socket: Socket;
        try {
          socket = new WebSocket(this.wsUrl()) as unknown as Socket;
        } catch {
          return resolve("no-hello");
        }
        const generation = this.attempt();
        let greeted = false;
        let over = false;
        let idle: ReturnType<typeof setTimeout> | undefined;
        const finish = (result: "again" | "stop" | "no-hello") => {
          if (over) return;
          over = true;
          clearTimeout(timer);
          clearTimeout(idle);
          controller.signal.removeEventListener("abort", abort);
          if (this.socket === socket) this.setSocket(null);
          socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null;
          try {
            socket.close();
          } catch {
            // Already closed.
          }
          if (result === "again" && !controller.signal.aborted) status("unreachable", "the connection to the demo server was lost");
          resolve(result);
        };
        const abort = () => finish("stop");
        controller.signal.addEventListener("abort", abort, { once: true });
        const timer = setTimeout(() => finish("no-hello"), this.wsTimeoutMs);
        const say = (frame: WsClientFrame) => socket.send(JSON.stringify(frame));
        socket.onopen = () => say({ type: "auth", token: this.token! });
        socket.onerror = () => undefined;
        socket.onclose = () => finish(greeted ? "again" : "no-hello");
        socket.onmessage = (message) => {
          clearTimeout(idle);
          idle = setTimeout(() => finish("again"), this.options.wsIdleMs ?? 50_000);
          let frame: WsServerFrame;
          try {
            frame = JSON.parse(String(message.data)) as WsServerFrame;
          } catch {
            return;
          }
          if (frame.type === "ready") say({ type: "subscribe", scopeId, viewerId, ...(cursor === null ? {} : { after: cursor }) });
          else if (frame.type === "subscribed") {
            greeted = true;
            clearTimeout(timer);
            this.chooser.greeted();
            cursor = frame.next;
            // A fresh connect or a resync brings the greeting (its `hello` says "live"); a resume brings nothing.
            for (const event of frame.events) take(event, generation);
            pause = 500;
            status("live");
            this.setSocket(socket);
          } else if (frame.type === "event") {
            // Again is a no-op: the log's numbers only grow.
            if (cursor !== null && frame.seq <= cursor) return;
            cursor = frame.seq;
            take(frame.event, generation);
          } else if (frame.type === "beat") say({ type: "pong" });
          else if (frame.type === "generate" || frame.type === "generate-resync" || frame.type === "generate-error") this.wsStreams.get(frame.id)?.(frame);
          else if (frame.type === "error" && frame.code === "UNAUTHORIZED") {
            // The socket's own frame for a token that is missing or wrong (the code this branch is for).
            this.refuse(this.attemptStamps.get(generation) ?? this.accessStamp(), "authentication");
            status("unreachable", frame.message);
            finish("stop");
          }
        };
      });

    /** One streaming connect, to its end. "poll": it did not say hello in time. */
    const streamOnce = async (): Promise<"again" | "stop" | "poll"> => {
      // A streamed connect has no numbers: what follows it starts as a fresh connect.
      cursor = null;
      const generation = this.attempt();
      const attempt = new AbortController();
      const abort = () => attempt.abort();
      controller.signal.addEventListener("abort", abort, { once: true });
      let greeted = false;
      let late = false;
      const timer = setTimeout(() => {
        if (greeted) return;
        late = true;
        attempt.abort();
      }, this.helloTimeoutMs);
      try {
        const response = await fetch(this.base + query, { headers: this.headers(), signal: attempt.signal });
        if (response.status !== 200 || !response.body) return (await refused(response, generation)) ? "again" : "stop";
        await readSse(response.body, (message) => {
          const event = JSON.parse(message.data) as ServerEvent;
          if (event.type === "hello") {
            greeted = true;
            this.chooser.greeted();
          }
          take(event, generation);
        });
        if (late) return "poll";
        if (!controller.signal.aborted) status("unreachable", "the event stream ended");
        return "again";
      } catch {
        if (late) return "poll";
        if (!controller.signal.aborted) status("unreachable", "the demo server could not be reached");
        return "again";
      } finally {
        clearTimeout(timer);
        controller.signal.removeEventListener("abort", abort);
      }
    };

    /** Long polls until one fails. The cursor outlives a failure: the next poll resumes after it. */
    const pollOn = async (): Promise<"again" | "stop"> => {
      const generation = this.attempt();
      try {
        while (!controller.signal.aborted) {
          // Each poll is its own question: what it brings is judged by when IT was started.
          this.attemptStamps.set(generation, this.accessStamp());
          const response: Response = await fetch(`${this.base}${query}&poll=1${cursor === null ? "" : `&after=${cursor}`}`, { headers: this.headers(), signal: AbortSignal.any([controller.signal, AbortSignal.timeout(POLL_TIMEOUT_MS)]) });
          if (response.status !== 200) return (await refused(response, generation)) ? "again" : "stop";
          const answer = (await response.json()) as EventsPollResponse;
          if (controller.signal.aborted) return "stop";
          if (answer.resync) {
            // The server's log no longer reaches back to the cursor: start as a fresh connect does.
            cursor = null;
            continue;
          }
          for (const event of answer.events) take(event, generation);
          cursor = answer.next;
          pause = 500;
          this.chooser.greeted();
          status("live");
        }
        return "stop";
      } catch {
        if (!controller.signal.aborted) status("unreachable", "the demo server could not be reached");
        return "again";
      }
    };

    const start = () => void run();
    const run = async () => {
      while (!controller.signal.aborted) {
        // Said once: a page that lost its server stays "unreachable" until it is live again.
        if (last === null) status("connecting");
        const result = this.mode === "ws" ? await wsOnce() : this.mode === "stream" ? await streamOnce() : await pollOn();
        if (result === "stop") {
          if (controller.signal.aborted) return;
          // Stopped for want of access (not by the caller): started again when access is back (setAccess).
          if (this.refused) return void this.stalled.add(start);
          // An attempt was refused and that refusal was NOT taken (it was late: of an attempt
          // started before access was restored). The page is accepted as far as it knows, so
          // the loop goes on with a new attempt; it must not end here with nobody to start it.
        }
        const next = this.chooser.failed(result === "again" || result === "stop" ? "lost" : "no-hello");
        this.use(this.chooser.current);
        if (!next.pause) continue;
        await pauseFor(pause);
        pause = Math.min(pause * 2, 8000);
      }
    };
    this.connecting = true;
    void run();
    return () => {
      this.connecting = false;
      this.stalled.delete(start);
      controller.abort();
    };
  }
}
