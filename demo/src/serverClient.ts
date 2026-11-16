/**
 * The page's connection to demo-server: the access token, JSON requests, and ONE event
 * stream per page for the scope (snapshots of its surfaces, the agent's turns).
 *
 * The token comes from the URL fragment (#token=...) the server printed, is kept in this
 * module's memory only and is taken out of the address bar. It is sent as a header; it
 * is not a model credential and the page never sees one.
 */
import { readSse } from "../../demo-server/src/sse";
import type { ErrorBody, ServerEvent, StatePush } from "../../demo-server/src/wire";
import { surfaceKey } from "../../demo-server/src/wire";

function takeToken(): string | null {
  if (typeof window === "undefined") return null;
  const token = /(?:^#|&)token=([0-9a-f]{16,128})/.exec(window.location.hash)?.[1] ?? null;
  if (token) window.history.replaceState(null, "", window.location.pathname + window.location.search);
  return token;
}

/** A failure the page can show: the server's own message, or that it was not reached. */
export class ServerError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

export type ConnectionStatus = "no-token" | "connecting" | "live" | "unreachable";

export class ServerConnection {
  /** `base`: "" in the page (its own origin, proxied to the server); a URL in a test. */
  constructor(private readonly base = "", readonly token: string | null = takeToken()) {}
  private readonly pushListeners = new Map<string, Set<(push: StatePush) => void>>();
  /** The newest snapshot seen per surface, for a pane that subscribes later. */
  private readonly latest = new Map<string, StatePush>();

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

  /** The scope's event stream, reconnecting with a growing pause. Returns how to stop it. */
  connect(scopeId: string, viewerId: string, onEvent: (event: ServerEvent) => void, onStatus: (status: ConnectionStatus, detail?: string) => void): () => void {
    if (!this.token) {
      onStatus("no-token");
      return () => undefined;
    }
    const controller = new AbortController();
    let pause = 500;
    const run = async () => {
      while (!controller.signal.aborted) {
        onStatus("connecting");
        try {
          const response = await fetch(`${this.base}/api/events?scopeId=${encodeURIComponent(scopeId)}&viewerId=${encodeURIComponent(viewerId)}`, { headers: this.headers(), signal: controller.signal });
          if (response.status !== 200 || !response.body) {
            const body = (await response.json().catch(() => null)) as ErrorBody | null;
            onStatus("unreachable", body?.error?.message ?? `the server answered ${response.status}`);
            if (response.status === 401 || response.status === 403) return; // retrying cannot help
          } else {
            await readSse(response.body, (message) => {
              const event = JSON.parse(message.data) as ServerEvent;
              if (event.type === "hello") {
                pause = 500;
                onStatus("live");
              } else if (event.type === "snapshot") {
                const key = surfaceKey(event.identity.scopeId, event.identity.surfaceId);
                const known = this.latest.get(key);
                // Never an older snapshot over a newer one, whatever order they arrive in.
                if (!known || known.identity.surfaceGeneration !== event.identity.surfaceGeneration || event.revision > known.revision) this.latest.set(key, event);
                for (const listener of [...(this.pushListeners.get(key) ?? [])]) listener(event);
              }
              onEvent(event);
            });
            if (!controller.signal.aborted) onStatus("unreachable", "the event stream ended");
          }
        } catch {
          if (!controller.signal.aborted) onStatus("unreachable", "the demo server could not be reached");
        }
        await new Promise((resolve) => setTimeout(resolve, pause));
        pause = Math.min(pause * 2, 8000);
      }
    };
    void run();
    return () => controller.abort();
  }
}
