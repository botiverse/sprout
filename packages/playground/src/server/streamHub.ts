/**
 * Resumable, monotonically sequenced HTTP SSE stream hub for `@sprout-build/playground`.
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
} from "@sprout-build/protocol/stream";
import type {
  ResumableStreamBuffer,
  SproutStreamDelivery,
  SproutStreamEvent,
  SproutStreamPart,
} from "@sprout-build/protocol/stream";
import { SECURITY_HEADERS } from "./auth";
import type { ChatMessage } from "./types";

const DEFAULT_FINISHED_STREAM_TTL_MS = 5 * 60_000;

export interface StreamHubOptions {
  /** Interval for `: keepalive` SSE comments (0 disables keepalive timers). Default 15_000 ms. */
  readonly heartbeatMs?: number;
  /** How long finished turn buffers stay replayable in memory. Default 5 minutes. */
  readonly finishedTtlMs?: number;
  /** Maximum events kept per stream buffer before head eviction (default 20_000). */
  readonly maxBufferedEvents?: number;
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
  const maxBufferedEvents = options.maxBufferedEvents;

  const buffers = new Map<string, ResumableStreamBuffer>();
  const evictTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const activeFinishers = new Map<string, Set<() => void>>();

  const registerFinisher = (key: string, finish: () => void) => {
    let set = activeFinishers.get(key);
    if (!set) {
      set = new Set();
      activeFinishers.set(key, set);
    }
    set.add(finish);
  };

  const unregisterFinisher = (key: string, finish: () => void) => {
    const set = activeFinishers.get(key);
    if (!set) return;
    set.delete(finish);
    if (set.size === 0) activeFinishers.delete(key);
  };

  const closeKeyResponses = (key: string) => {
    const set = activeFinishers.get(key);
    if (!set) return;
    for (const finish of [...set]) {
      finish();
    }
  };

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
    closeKeyResponses(key);
    buffers.get(key)?.close();
    const buf = createResumableStreamBuffer(key, maxBufferedEvents ? { maxEvents: maxBufferedEvents } : undefined);
    buffers.set(key, buf);
    return buf;
  };

  const scheduleEviction = (chatId: string, messageId: string, buffer: ResumableStreamBuffer) => {
    const key = streamKey(chatId, messageId);
    if (buffers.get(key) !== buffer) return;
    clearEvictTimer(key);
    if (finishedTtlMs <= 0) {
      buffer.close();
      buffers.delete(key);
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
    for (const key of [...activeFinishers.keys()]) {
      if (key.startsWith(prefix)) {
        closeKeyResponses(key);
      }
    }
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

    let ended = false;
    let keepalive: ReturnType<typeof setInterval> | null = null;
    let unsubscribe = () => {};

    const cleanup = () => {
      if (keepalive !== null) {
        clearInterval(keepalive);
        keepalive = null;
      }
      unsubscribe();
      unregisterFinisher(key, finishResponse);
    };

    const finishResponse = () => {
      if (ended) return;
      ended = true;
      cleanup();
      if (!res.writableEnded && !res.destroyed) res.end();
    };

    registerFinisher(key, finishResponse);

    const writeEvent = (ev: SproutStreamEvent) => {
      if (ended || res.writableEnded || res.destroyed) return;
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

    const probe = buf.replay(afterSeq);
    if (probe.gap) {
      if (buf.isTerminal) {
        emitSyntheticDone();
        return;
      }
      // Head eviction dropped earlier events (e.g. part.start / early deltas).
      // Emit authoritative part.replace catch-up frames from `message.parts` up to `snapSeq`
      // with strictly increasing sequence IDs, then subscribe strictly AFTER `snapSeq`.
      const snapSeq = buf.lastSeq;
      const snapParts = message.parts ? [...message.parts] : [];
      const count = snapParts.length;
      if (count > 0) {
        const startSeq = Math.max(afterSeq + 1, snapSeq - count + 1);
        for (let i = 0; i < count; i += 1) {
          const part = snapParts[i]!;
          const seq = Math.min(snapSeq, startSeq + i);
          writeEvent({
            seq,
            streamId: key,
            type: SPROUT_STREAM_EVENT_TYPE.PART_REPLACE,
            partId: part.partId,
            kind: part.kind,
            ...(part.kind === SPROUT_STREAM_PART_KIND.SPROUT
              ? { surfaceId: part.surfaceId, segmentIndex: part.segmentIndex }
              : {}),
            content: part.content,
            closed: part.closed,
          });
        }
      }
      const subAfterGap = buf.subscribe(snapSeq, writeEvent);
      unsubscribe = subAfterGap.unsubscribe;
      if (subAfterGap.alreadyTerminal || ended) {
        if (!ended) emitSyntheticDone();
        else finishResponse();
        return;
      }
    } else {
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
    }

    // Initial comment flushes proxy buffers immediately during silent thinking periods.
    if (!ended && !res.writableEnded && !res.destroyed) {
      res.write(formatSseComment("connected"));
    }
    if (heartbeatMs > 0) {
      keepalive = setInterval(() => {
        if (ended || res.writableEnded || res.destroyed) {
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
    for (const key of [...activeFinishers.keys()]) {
      closeKeyResponses(key);
    }
    activeFinishers.clear();
    for (const buf of buffers.values()) buf.close();
    buffers.clear();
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
