/**
 * Bounded, monotonically sequenced in-memory stream buffer supporting atomic
 * cursor replay (`Last-Event-ID` / `afterSeq`) and live fan-out for resumable SSE.
 */
import { SPROUT_STREAM_EVENT_TYPE } from "./types.js";
import type { SproutStreamEvent, SproutStreamEventPayload } from "./types.js";

export const DEFAULT_MAX_BUFFERED_STREAM_EVENTS = 20_000;

export interface ResumableStreamSubscribeResult {
  readonly replayedCount: number;
  readonly gap: boolean;
  readonly alreadyTerminal: boolean;
  readonly unsubscribe: () => void;
}

export interface ResumableStreamBuffer {
  readonly streamId: string;
  readonly lastSeq: number;
  readonly isTerminal: boolean;
  readonly createdAt: number;
  readonly finishedAt: number | null;
  append(payload: SproutStreamEventPayload): SproutStreamEvent;
  replay(afterSeq: number): { readonly events: readonly SproutStreamEvent[]; readonly gap: boolean };
  subscribe(
    afterSeq: number,
    listener: (event: SproutStreamEvent) => void,
  ): ResumableStreamSubscribeResult;
  close(): void;
}

export function createResumableStreamBuffer(
  streamId: string,
  options: { readonly maxEvents?: number; readonly now?: () => number } = {},
): ResumableStreamBuffer {
  const maxEvents = Math.max(16, options.maxEvents ?? DEFAULT_MAX_BUFFERED_STREAM_EVENTS);
  const now = options.now ?? (() => Date.now());
  const createdAt = now();
  let finishedAt: number | null = null;
  let seq = 0;
  let terminal = false;
  let closed = false;
  let firstBufferedSeq = 1;
  const events: SproutStreamEvent[] = [];
  const listeners = new Set<(event: SproutStreamEvent) => void>();

  const append = (payload: SproutStreamEventPayload): SproutStreamEvent => {
    seq += 1;
    const event = { ...payload, seq, streamId } as SproutStreamEvent;
    events.push(event);
    if (events.length > maxEvents) {
      const overflow = events.length - maxEvents;
      events.splice(0, overflow);
      firstBufferedSeq = events[0]!.seq;
    }
    if (payload.type === SPROUT_STREAM_EVENT_TYPE.TURN_DONE) {
      terminal = true;
      finishedAt = now();
    }
    for (const listener of [...listeners]) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber errors so one broken client never breaks fan-out.
      }
    }
    if (terminal) {
      listeners.clear();
    }
    return event;
  };

  const replay = (afterSeq: number): { readonly events: readonly SproutStreamEvent[]; readonly gap: boolean } => {
    const safeAfter = Number.isSafeInteger(afterSeq) && afterSeq >= 0 ? afterSeq : 0;
    const gap = events.length > 0 && safeAfter > 0 && safeAfter + 1 < firstBufferedSeq;
    const missed = events.filter((e) => e.seq > safeAfter);
    return { events: missed, gap };
  };

  const subscribe = (
    afterSeq: number,
    listener: (event: SproutStreamEvent) => void,
  ): ResumableStreamSubscribeResult => {
    const { events: missed, gap } = replay(afterSeq);
    for (const ev of missed) {
      listener(ev);
    }
    if (terminal || closed) {
      return {
        replayedCount: missed.length,
        gap,
        alreadyTerminal: true,
        unsubscribe: () => {},
      };
    }
    listeners.add(listener);
    return {
      replayedCount: missed.length,
      gap,
      alreadyTerminal: false,
      unsubscribe: () => {
        listeners.delete(listener);
      },
    };
  };

  return {
    streamId,
    get lastSeq() {
      return seq;
    },
    get isTerminal() {
      return terminal;
    },
    createdAt,
    get finishedAt() {
      return finishedAt;
    },
    append,
    replay,
    subscribe,
    close() {
      closed = true;
      listeners.clear();
    },
  };
}
