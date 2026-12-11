/**
 * Resumable HTTP SSE client (`fetch` + `ReadableStream` + `Last-Event-ID`)
 * for `@sprout-build/playground`. Automatically reconnects with cursor replay on
 * transient network/tunnel drops without losing or duplicating typed events.
 */
import {
  SPROUT_STREAM_EVENT_TYPE,
  SseLineParser,
  decodeSseSproutEvent,
} from "@sprout-build/protocol/stream";
import type { SproutStreamEvent } from "@sprout-build/protocol/stream";

const RETRY_BASE_MS = 300;
const RETRY_MAX_MS = 3_000;

export interface OpenResumableStreamOptions {
  readonly url: string;
  readonly token?: string;
  readonly initialAfterSeq?: number;
  readonly onEvent: (event: SproutStreamEvent) => void;
  readonly onTerminal?: () => void;
  readonly onUnauthorized?: () => void;
}

export interface ResumableStreamHandle {
  close(): void;
}

export function openResumableMessageStream(
  options: OpenResumableStreamOptions,
): ResumableStreamHandle {
  const { url, token, onEvent, onTerminal, onUnauthorized } = options;
  let lastSeq =
    typeof options.initialAfterSeq === "number" &&
    Number.isSafeInteger(options.initialAfterSeq) &&
    options.initialAfterSeq > 0
      ? options.initialAfterSeq
      : 0;
  let closed = false;
  let terminal = false;
  let attempt = 0;
  let activeAbort: AbortController | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;

  const scheduleReconnect = () => {
    if (closed || terminal || retryTimer !== null) return;
    const delay = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.min(attempt, 4));
    attempt += 1;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void pump();
    }, delay);
  };

  const pump = async (): Promise<void> => {
    if (closed || terminal) return;
    const ac = new AbortController();
    activeAbort = ac;

    try {
      const targetUrl = lastSeq > 0 ? `${url}?after=${lastSeq}` : url;
      const res = await fetch(targetUrl, {
        method: "GET",
        credentials: "same-origin",
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          Accept: "text/event-stream",
          ...(lastSeq > 0 ? { "Last-Event-ID": String(lastSeq) } : {}),
        },
        signal: ac.signal,
      });

      if (closed || terminal) {
        void res.body?.cancel();
        return;
      }
      if (res.status === 401 || res.status === 404) {
        void res.body?.cancel();
        terminal = true;
        if (res.status === 401) onUnauthorized?.();
        onTerminal?.();
        return;
      }
      const contentType = res.headers.get("content-type") ?? "";
      if (!res.ok || !res.body || !contentType.toLowerCase().includes("text/event-stream")) {
        void res.body?.cancel();
        scheduleReconnect();
        return;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      const parser = new SseLineParser();

      const handleDecoded = (ev: SproutStreamEvent | null) => {
        if (!ev || closed || terminal) return;
        attempt = 0;
        if (ev.seq <= lastSeq && ev.type !== SPROUT_STREAM_EVENT_TYPE.TURN_DONE) {
          return;
        }
        if (ev.seq > lastSeq) lastSeq = ev.seq;
        onEvent(ev);
        if (ev.type === SPROUT_STREAM_EVENT_TYPE.TURN_DONE) {
          terminal = true;
          onTerminal?.();
        }
      };

      try {
        while (!closed && !terminal) {
          const { done, value } = await reader.read();
          if (done) break;
          const text = decoder.decode(value, { stream: true });
          if (text.includes(":")) attempt = 0;
          for (const frame of parser.push(text)) {
            handleDecoded(decodeSseSproutEvent(frame));
            if (closed || terminal) break;
          }
        }
        if (!closed && !terminal) {
          const flushed = decoder.decode();
          if (flushed) {
            for (const frame of parser.push(flushed)) {
              handleDecoded(decodeSseSproutEvent(frame));
              if (closed || terminal) break;
            }
          }
          for (const frame of parser.finish()) {
            handleDecoded(decodeSseSproutEvent(frame));
            if (closed || terminal) break;
          }
        }
      } finally {
        reader.releaseLock();
      }

      if (!closed && !terminal) {
        scheduleReconnect();
      }
    } catch {
      if (!closed && !terminal && !ac.signal.aborted) {
        scheduleReconnect();
      }
    } finally {
      if (activeAbort === ac) activeAbort = null;
    }
  };

  void pump();

  return {
    close() {
      closed = true;
      if (retryTimer !== null) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      activeAbort?.abort();
      activeAbort = null;
    },
  };
}
