/**
 * The page's connection to demo-server: the access token, JSON requests, and ONE event
 * stream per page for the scope (snapshots of its surfaces, the agent's turns).
 *
 * The token comes from the URL fragment (#token=...) the server printed, stays there (so a reload
 * still has it) and is nowhere else: not in storage, not in a cookie. It is sent as a header; it
 * is not a model credential and the page never sees one.
 *
 * TWO TRANSPORTS for what the server pushes (the scope's events, a generate turn's text):
 *   - "stream" (the default): a response body read as it arrives (SSE over fetch);
 *   - "poll": long polls, each a response that ENDS, for a page that reaches the server
 *     through something that holds a streamed body back until its end (seen with a
 *     Cloudflare quick tunnel: the page stayed on "Connecting..." for ever).
 * "poll" is chosen by `&transport=poll` in the URL fragment, or by itself when a streaming
 * connect has not delivered its `hello` within 4 s; then it stays for the rest of the
 * page's life. Both transports hand the same events to the same handlers.
 */
import { readSse } from "../../demo-server/src/sse";
import type { ErrorBody, EventsPollResponse, GeneratePollResponse, GeneratePollStart, ServerEvent, StatePush } from "../../demo-server/src/wire";
import { surfaceKey } from "../../demo-server/src/wire";

function readToken(): string | null {
  if (typeof window === "undefined") return null;
  // Left in the fragment: a reload finds it again. A fragment is not sent to any server.
  return /(?:^#|&)token=([0-9a-f]{16,128})/.exec(window.location.hash)?.[1] ?? null;
}

export type Transport = "stream" | "poll";

function readTransport(): Transport {
  if (typeof window === "undefined") return "stream";
  return /(?:^#|&)transport=poll(?:&|$)/.test(window.location.hash) ? "poll" : "stream";
}

export interface ConnectionOptions {
  /** Default: "poll" when the URL fragment says `transport=poll`, else "stream". */
  transport?: Transport;
  /** How long a streaming connect may take to deliver `hello` before the page polls instead. Default 4000 ms. */
  helloTimeoutMs?: number;
}

/** A long poll that got no answer in this time is given up and asked again (the server holds one for about 20 s). */
const POLL_TIMEOUT_MS = 45_000;
/** Failed polls of one generate stream in a row before the run fails. */
const POLL_RETRIES = 4;
const pauseFor = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** A failure the page can show: the server's own message, or that it was not reached. */
export class ServerError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

export type ConnectionStatus = "no-token" | "connecting" | "live" | "unreachable";

export class ServerConnection {
  /** `base`: "" in the page (its own origin, proxied to the server); a URL in a test. */
  constructor(private readonly base = "", readonly token: string | null = readToken(), options: ConnectionOptions = {}) {
    this.mode = options.transport ?? readTransport();
    this.helloTimeoutMs = options.helloTimeoutMs ?? 4000;
  }
  private mode: Transport;
  private readonly helloTimeoutMs: number;
  private readonly transportListeners = new Set<(transport: Transport) => void>();
  private readonly pushListeners = new Map<string, Set<(push: StatePush) => void>>();
  /** The newest snapshot seen per surface, for a pane that subscribes later. */
  private readonly latest = new Map<string, StatePush>();

  /** The transport in use now. It changes at most once, from "stream" to "poll". */
  get transport(): Transport {
    return this.mode;
  }
  /** Told when the page falls back to polling. */
  onTransport(listener: (transport: Transport) => void): () => void {
    this.transportListeners.add(listener);
    return () => void this.transportListeners.delete(listener);
  }
  private usePoll(): void {
    if (this.mode === "poll") return;
    this.mode = "poll";
    for (const listener of [...this.transportListeners]) listener("poll");
  }

  headers(): Record<string, string> {
    return { "content-type": "application/json", "x-sprout-token": this.token ?? "" };
  }

  private async fail(response: Response): Promise<never> {
    const body = (await response.json().catch(() => null)) as ErrorBody | null;
    throw new ServerError(response.status, body?.error?.code ?? "HTTP", body?.error?.message ?? `the server answered ${response.status}`);
  }

  /** A JSON request. `okStatuses`: statuses whose body is an answer, not an error. */
  async request<T>(method: "GET" | "POST", path: string, body?: unknown, okStatuses: readonly number[] = [200]): Promise<T> {
    let response: Response;
    try {
      response = await fetch(this.base + path, { method, headers: this.headers(), ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    } catch {
      throw new ServerError(0, "UNREACHABLE", "the demo server could not be reached");
    }
    if (!okStatuses.includes(response.status)) return this.fail(response);
    return (await response.json()) as T;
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
   * A generate turn's events, by the transport in use. Both hand `onEvent` the server's
   * GenerateEvents in the order the server made them; the caller places text segments by
   * their own seq / offset, so one that arrives again (a poll asked twice) is its no-op.
   * Resolves when the server's stream ended; throws ServerError when it was refused.
   * Aborting `signal` stops the server's turn: by closing the streamed response, or by the
   * cancel endpoint for a polled one.
   */
  async generate(body: Record<string, unknown>, signal: AbortSignal, onEvent: (event: unknown) => void): Promise<void> {
    if (this.mode === "stream") return this.stream("/api/generate", body, signal, onEvent);
    // Not aborted in flight: the turn may have started, and then it needs its id to be stopped.
    const { streamId } = await this.request<GeneratePollStart>("POST", "/api/generate", { ...body, poll: true });
    const path = `/api/generate/${encodeURIComponent(streamId)}`;
    const stop = () => void fetch(`${this.base}${path}/cancel`, { method: "POST", headers: this.headers() }).catch(() => undefined);
    if (signal.aborted) return stop();
    signal.addEventListener("abort", stop, { once: true });
    try {
      let after = 0;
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
        for (const event of answer.events) onEvent(event);
        after = answer.next;
        if (answer.ended) return;
      }
    } finally {
      signal.removeEventListener("abort", stop);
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
  connect(scopeId: string, viewerId: string, onEvent: (event: ServerEvent) => void, onStatus: (status: ConnectionStatus, detail?: string) => void): () => void {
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
    /** One event, whichever transport brought it. */
    const take = (event: ServerEvent) => {
      if (event.type === "hello") {
        pause = 500;
        status("live");
      } else if (event.type === "snapshot") {
        const key = surfaceKey(event.identity.scopeId, event.identity.surfaceId);
        const known = this.latest.get(key);
        // Never an older snapshot over a newer one, whatever order they arrive in.
        if (!known || known.identity.surfaceGeneration !== event.identity.surfaceGeneration || event.revision > known.revision) this.latest.set(key, event);
        for (const listener of [...(this.pushListeners.get(key) ?? [])]) listener(event);
      }
      onEvent(event);
    };
    /** false: asking again cannot help. */
    const refused = async (response: Response): Promise<boolean> => {
      const body = (await response.json().catch(() => null)) as ErrorBody | null;
      status("unreachable", body?.error?.message ?? `the server answered ${response.status}`);
      return response.status !== 401 && response.status !== 403;
    };

    /** One streaming connect, to its end. "poll": it did not say hello in time. */
    const streamOnce = async (): Promise<"again" | "stop" | "poll"> => {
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
        if (response.status !== 200 || !response.body) return (await refused(response)) ? "again" : "stop";
        await readSse(response.body, (message) => {
          const event = JSON.parse(message.data) as ServerEvent;
          if (event.type === "hello") greeted = true;
          take(event);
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
    let cursor: number | null = null;
    const pollOn = async (): Promise<"again" | "stop"> => {
      try {
        while (!controller.signal.aborted) {
          const response: Response = await fetch(`${this.base}${query}&poll=1${cursor === null ? "" : `&after=${cursor}`}`, { headers: this.headers(), signal: AbortSignal.any([controller.signal, AbortSignal.timeout(POLL_TIMEOUT_MS)]) });
          if (response.status !== 200) return (await refused(response)) ? "again" : "stop";
          const answer = (await response.json()) as EventsPollResponse;
          if (controller.signal.aborted) return "stop";
          if (answer.resync) {
            // The server's log no longer reaches back to the cursor: start as a fresh connect does.
            cursor = null;
            continue;
          }
          for (const event of answer.events) take(event);
          cursor = answer.next;
          pause = 500;
          status("live");
        }
        return "stop";
      } catch {
        if (!controller.signal.aborted) status("unreachable", "the demo server could not be reached");
        return "again";
      }
    };

    const run = async () => {
      while (!controller.signal.aborted) {
        if (last !== "live") status("connecting");
        const result = this.mode === "stream" ? await streamOnce() : await pollOn();
        if (result === "stop") return;
        if (result === "poll") {
          this.usePoll();
          continue;
        }
        await pauseFor(pause);
        pause = Math.min(pause * 2, 8000);
      }
    };
    void run();
    return () => controller.abort();
  }
}
