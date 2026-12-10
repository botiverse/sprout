/**
 * Resumable, monotonically sequenced HTTP SSE stream hub for `@sprout/playground`.
 *
 * Each assistant turn (or on-demand repair) owns a bounded `ResumableStreamBuffer`
 * keyed by `${chatId}:${messageId}`. Clients connect via `GET .../stream` with
 * `Last-Event-ID` or `?after=<seq>` to atomically replay missed typed events and
 * continue streaming live until `turn.done`.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  SPROUT_STREAM_EVENT_TYPE,
  SPROUT_STREAM_PART_KIND,
  StreamSegmenter,
  applyStreamEventToParts,
  createResumableStreamBuffer,
  formatSseComment,
  formatSseEvent,
  parseLastEventId,
} from "@sprout/protocol/stream";
import type {
  ResumableStreamBuffer,
  SproutStreamDelivery,
  SproutStreamEvent,
  SproutStreamPart,
} from "@sprout/protocol/stream";
import { SECURITY_HEADERS } from "./auth";
import type { ChatMessage } from "./types";

const DEFAULT_FINISHED_STREAM_TTL_MS = 5 * 60_000;

export interface StreamHubOptions {
  /** Interval for `: keepalive` SSE comments (0 disables keepalive timers). Default 15_000 ms. */
  readonly heartbeatMs?: number;
  /** How long finished turn buffers stay replayable in memory. Default 5 minutes. */
  readonly finishedTtlMs?: number;
}

export interface StreamHub {
  open(chatId: string, messageId: string): ResumableStreamBuffer;
  get(chatId: string, messageId: string): ResumableStreamBuffer | undefined;
  scheduleEviction(chatId: string, messageId: string, buffer: ResumableStreamBuffer): void;
  deleteChat(chatId: string): void;
  serveSseStream(
    req: IncomingMessage,
    res: ServerResponse,
    opts: {
      readonly chatId: string;
      readonly messageId: string;
      readonly message: ChatMessage;
      readonly afterParam?: string | null;
    },
  ): void;
  close(): void;
}

function streamKey(chatId: string, messageId: string): string {
  return `${chatId}:${messageId}`;
}

export function createStreamHub(options: StreamHubOptions = {}): StreamHub {
  const heartbeatMs = options.heartbeatMs ?? 15_000;
  const finishedTtlMs = options.finishedTtlMs ?? DEFAULT_FINISHED_STREAM_TTL_MS;

  const buffers = new Map<string, ResumableStreamBuffer>();
  const evictTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const activeResponses = new Set<ServerResponse>();

  const clearEvictTimer = (key: string) => {
    const t = evictTimers.get(key);
    if (t !== undefined) {
      clearTimeout(t);
      evictTimers.delete(key);
    }
  };

  const open = (chatId: string, messageId: string): ResumableStreamBuffer => {
    const key = streamKey(chatId, messageId);
    clearEvictTimer(key);
    buffers.get(key)?.close();
    const buf = createResumableStreamBuffer(key);
    buffers.set(key, buf);
    return buf;
  };

  const scheduleEviction = (chatId: string, messageId: string, buffer: ResumableStreamBuffer) => {
    const key = streamKey(chatId, messageId);
    clearEvictTimer(key);
    if (finishedTtlMs <= 0) {
      if (buffers.get(key) === buffer) {
        buffer.close();
        buffers.delete(key);
      }
      return;
    }
    const timer = setTimeout(() => {
      evictTimers.delete(key);
      if (buffers.get(key) === buffer) {
        buffer.close();
        buffers.delete(key);
      }
    }, finishedTtlMs);
    timer.unref?.();
    evictTimers.set(key, timer);
  };

  const deleteChat = (chatId: string) => {
    const prefix = `${chatId}:`;
    for (const [key, buf] of buffers.entries()) {
      if (key.startsWith(prefix)) {
        clearEvictTimer(key);
        buf.close();
        buffers.delete(key);
      }
    }
  };

  const serveSseStream: StreamHub["serveSseStream"] = (req, res, { chatId, messageId, message, afterParam }) => {
    const key = streamKey(chatId, messageId);
    const rawHeaderId = req.headers["last-event-id"];
    const headerStr = Array.isArray(rawHeaderId) ? rawHeaderId[0] : rawHeaderId;
    const afterSeq = parseLastEventId(headerStr ?? afterParam);

    res.writeHead(200, {
      ...SECURITY_HEADERS,
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders?.();
    activeResponses.add(res);

    let ended = false;
    let keepalive: ReturnType<typeof setInterval> | null = null;
    let unsubscribe = () => {};

    const cleanup = () => {
      if (keepalive !== null) {
        clearInterval(keepalive);
        keepalive = null;
      }
      unsubscribe();
      activeResponses.delete(res);
    };

    const finishResponse = () => {
      if (ended) return;
      ended = true;
      cleanup();
      if (!res.writableEnded) res.end();
    };

    const writeEvent = (ev: SproutStreamEvent) => {
      if (ended || res.writableEnded) return;
      res.write(formatSseEvent(ev));
      if (ev.type === SPROUT_STREAM_EVENT_TYPE.TURN_DONE) {
        finishResponse();
      }
    };

    req.once("close", cleanup);
    res.once("close", cleanup);

    const emitSyntheticDone = () => {
      const syntheticDone: SproutStreamEvent = {
        seq: Math.max(afterSeq + 1, message.streamSeq ?? 1),
        streamId: key,
        type: SPROUT_STREAM_EVENT_TYPE.TURN_DONE,
        status: message.status && message.status !== "streaming" ? message.status : "done",
        ...(message.error ? { error: message.error } : {}),
        content: message.content,
        ...(message.reasoning ? { reasoning: message.reasoning } : {}),
        ...(message.timing ? { timing: message.timing } : {}),
        ...(message.autoRepaired !== undefined ? { autoRepaired: message.autoRepaired } : {}),
        ...(message.parts ? { parts: message.parts } : {}),
      };
      writeEvent(syntheticDone);
      finishResponse();
    };

    const buf = buffers.get(key);
    if (!buf) {
      // Buffer already evicted or message restored from disk: emit a synthetic terminal frame
      // so reconnecting clients always converge cleanly.
      emitSyntheticDone();
      return;
    }

    const sub = buf.subscribe(afterSeq, writeEvent);
    unsubscribe = sub.unsubscribe;
    if (sub.alreadyTerminal || ended) {
      // If the client connected with afterSeq >= buf.lastSeq after turn.done was already emitted,
      // replay yielded 0 frames; emit a synthetic terminal frame so the client converges cleanly
      // instead of treating an empty EOF as a dropped connection.
      if (!ended) emitSyntheticDone();
      else finishResponse();
      return;
    }

    // Initial comment flushes proxy buffers immediately during silent thinking periods.
    res.write(formatSseComment("connected"));
    if (heartbeatMs > 0) {
      keepalive = setInterval(() => {
        if (ended || res.writableEnded) {
          cleanup();
          return;
        }
        res.write(formatSseComment("keepalive"));
      }, heartbeatMs);
      keepalive.unref?.();
    }
  };

  const close = () => {
    for (const timer of evictTimers.values()) clearTimeout(timer);
    evictTimers.clear();
    for (const buf of buffers.values()) buf.close();
    buffers.clear();
    for (const res of activeResponses) {
      if (!res.writableEnded) res.end();
    }
    activeResponses.clear();
  };

  return {
    open,
    get: (chatId, messageId) => buffers.get(streamKey(chatId, messageId)),
    scheduleEviction,
    deleteChat,
    serveSseStream,
    close,
  };
}

/** Build static typed parts from an already-complete message (oneshot or repair baseline). */
export function segmentCompleteMessage(
  messageId: string,
  content: string,
  reasoning?: string,
): SproutStreamPart[] {
  const seg = new StreamSegmenter({ messageId });
  if (reasoning) seg.pushReasoning(reasoning);
  if (content) seg.pushText(content);
  seg.finish();
  return seg.snapshotParts();
}

export interface TurnStreamDriver {
  readonly buffer: ResumableStreamBuffer;
  pushReasoning(delta: string): void;
  pushText(chunk: string): void;
  finishLiveContent(): void;
  emitRepairReasoning(delta: string): void;
  emitSproutReplace(segmentIndex: number, nextSource: string): void;
  complete(opts?: { readonly skipOneshotSegment?: boolean }): void;
}

/**
 * Coordinates `StreamSegmenter` + `ResumableStreamBuffer` + `ChatMessage.parts/streamSeq`
 * for one assistant generation or manual repair turn.
 */
export function createTurnStreamDriver(
  hub: StreamHub,
  chatId: string,
  msg: ChatMessage,
  delivery: SproutStreamDelivery,
  seedFromExisting = false,
): TurnStreamDriver {
  const buffer = hub.open(chatId, msg.id);
  const segmenter = new StreamSegmenter({ messageId: msg.id });
  const isStream = delivery === "stream";
  let repairReasoningPartId: string | null = null;
  let repairReasoningOffset = 0;

  let parts: SproutStreamPart[] = seedFromExisting
    ? segmentCompleteMessage(msg.id, msg.content, msg.reasoning)
    : [];

  const startEv = buffer.append({
    type: SPROUT_STREAM_EVENT_TYPE.TURN_START,
    chatId,
    messageId: msg.id,
    delivery,
    provider: msg.provider,
    model: msg.model,
  });
  msg.streamSeq = startEv.seq;
  if (isStream) {
    msg.parts = parts;
  }

  const applyAndSync = (ev: SproutStreamEvent) => {
    parts = applyStreamEventToParts(parts, ev);
    msg.parts = parts;
    msg.streamSeq = ev.seq;
  };

  return {
    buffer,
    pushReasoning(delta) {
      if (!delta || !isStream) return;
      for (const payload of segmenter.pushReasoning(delta)) {
        applyAndSync(buffer.append(payload));
      }
    },
    pushText(chunk) {
      if (!chunk || !isStream) return;
      for (const payload of segmenter.pushText(chunk)) {
        applyAndSync(buffer.append(payload));
      }
    },
    finishLiveContent() {
      if (!isStream) return;
      for (const payload of segmenter.finish()) {
        applyAndSync(buffer.append(payload));
      }
    },
    emitRepairReasoning(delta) {
      if (!delta || !isStream) return;
      if (!repairReasoningPartId) {
        repairReasoningPartId = `${msg.id}:repair:${Date.now()}`;
        repairReasoningOffset = 0;
        applyAndSync(
          buffer.append({
            type: SPROUT_STREAM_EVENT_TYPE.PART_START,
            partId: repairReasoningPartId,
            kind: SPROUT_STREAM_PART_KIND.REASONING,
          }),
        );
      }
      applyAndSync(
        buffer.append({
          type: SPROUT_STREAM_EVENT_TYPE.PART_DELTA,
          partId: repairReasoningPartId,
          kind: SPROUT_STREAM_PART_KIND.REASONING,
          offset: repairReasoningOffset,
          delta,
        }),
      );
      repairReasoningOffset += delta.length;
    },
    emitSproutReplace(segmentIndex, nextSource) {
      if (!isStream) return;
      const surfaceId = `${msg.id}-${segmentIndex}`;
      const existing = parts.find(
        (p) => p.kind === SPROUT_STREAM_PART_KIND.SPROUT && p.segmentIndex === segmentIndex,
      );
      const partId = existing?.partId ?? `${msg.id}:sprout:${segmentIndex}`;
      applyAndSync(
        buffer.append({
          type: SPROUT_STREAM_EVENT_TYPE.PART_REPLACE,
          partId,
          kind: SPROUT_STREAM_PART_KIND.SPROUT,
          surfaceId,
          segmentIndex,
          content: nextSource,
          closed: true,
        }),
      );
    },
    complete(opts = {}) {
      if (isStream) {
        for (const payload of segmenter.finish()) {
          applyAndSync(buffer.append(payload));
        }
        if (repairReasoningPartId) {
          applyAndSync(
            buffer.append({
              type: SPROUT_STREAM_EVENT_TYPE.PART_END,
              partId: repairReasoningPartId,
              kind: SPROUT_STREAM_PART_KIND.REASONING,
              closed: true,
            }),
          );
          repairReasoningPartId = null;
        }
      } else if (!opts.skipOneshotSegment) {
        parts = segmentCompleteMessage(msg.id, msg.content, msg.reasoning);
        msg.parts = parts;
      }

      const doneEv = buffer.append({
        type: SPROUT_STREAM_EVENT_TYPE.TURN_DONE,
        status: msg.status && msg.status !== "streaming" ? msg.status : "done",
        ...(msg.error ? { error: msg.error } : {}),
        content: msg.content,
        ...(msg.reasoning ? { reasoning: msg.reasoning } : {}),
        ...(msg.timing ? { timing: msg.timing } : {}),
        ...(msg.autoRepaired !== undefined ? { autoRepaired: msg.autoRepaired } : {}),
        parts: msg.parts,
      });
      msg.streamSeq = doneEv.seq;
      hub.scheduleEviction(chatId, msg.id, buffer);
    },
  };
}
