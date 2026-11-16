/**
 * Where a block's source comes from, as the page sees it. A ModelStream turns "give me
 * a block" into chunks of source text; the page pushes them into a SourceStream handle
 * (@genui/renderer-react), which is all the surfaces know about.
 *
 * Two implementations:
 *   - ServerModelStream: demo-server's POST /api/generate (the agent's answer as numbered
 *     segments: an SSE body, or long polls of the same events when the connection polls,
 *     see serverClient.ts), with the genui block cut out of the answer as it arrives;
 *   - ReplayModelStream: a text the page already has, cut into chunks on a timer. Offline;
 *     not a model and not a network stream.
 *
 * THE TRANSPORT RULES ServerModelStream keeps (DECISIONS-step5 item 15(2)):
 *   - one run is bound to the server's streamId; a segment is placed by its sequence
 *     number and its UTF-16 offset in the answer (the UTF-8 decoding across network
 *     chunks is readSse's). The polled transport feeds the same events into the same
 *     placement: a poll answered twice is segments arriving again;
 *   - a segment that arrives again with the same text is a no-op, with another text the
 *     run fails (SOURCE_CONFLICT); a segment ahead of its turn waits in a buffer of at
 *     most 16, a gap that does not close fails the run: nothing is skipped;
 *   - the end of the response, a network error or a cancel NEVER finishes the source.
 *     Only the server's `done` event, with a length equal to what was received, and a
 *     block that was closed, does (onDone with the source's length);
 *   - anything else ends as onError (or onCancelled for the server's own cancellation):
 *     the caller ends the stream handle with fail() / cancel(), and the surface itself
 *     shows the unfinished preview as cancelled / failed, read-only;
 *   - after cancel() no callback of the run fires any more, so a late event of an old run
 *     cannot touch a new one.
 *   - one stream id, whichever transport: a streamed response that breaks is continued
 *     by polls of the same id (serverClient.generate); the same placement rules make
 *     overlapping answers of two connections exactly-once. A `done` that arrives before
 *     the segments in front of it waits for them;
 *   - a poller the server's log can no longer serve gets a `resync`: the whole answer so
 *     far and the stream's state (running / completed with length / cancelled / error).
 *     What was received must be its beginning; the rest is taken from it.
 * Not done: no digest check (the length is checked, a digest is not sent).
 */
import type { SurfaceIdentity } from "@sprout-ui/state-action";
import { FenceParser } from "../../demo-server/src/fence";
import type { GenerateEvent, GenerateResync } from "../../demo-server/src/wire";
import { streamEndWords } from "./durability";
import { ServerError } from "./serverClient";
import type { ServerConnection } from "./serverClient";

export interface ModelStreamEvents {
  /** The next piece of source text, in order. */
  onChunk(text: string): void;
  /** The source is complete: `length` UTF-16 code units, when the transport knows it. */
  onDone(check?: { length: number }): void;
  /** The run ended without a complete source (failed, refused). */
  onError(error: Error): void;
  /** The far end cancelled the run (the server's `cancelled` event: stopped there, or
   *  abandoned). Not a failure and not a completion. Without it, onError is called. */
  onCancelled?(reason: string): void;
  /** Text of the answer outside the block. */
  onProse?(text: string): void;
}

export interface ModelStreamRequest {
  /** What to generate. The replay implementation ignores it. */
  prompt: string;
  /** The surface the answer is for, and its present source (ServerModelStream). */
  surface?: { identity: SurfaceIdentity; currentSource?: string };
}

export interface ModelStream {
  start(request: ModelStreamRequest, events: ModelStreamEvents): { cancel(): void };
}

export interface ReplayOptions {
  /** Characters per chunk. */
  chunkSize: number;
  /** ms between chunks. */
  intervalMs: number;
}

/** Replays a known text as chunks. See the header: this is not a model. */
export class ReplayModelStream implements ModelStream {
  constructor(private readonly text: string, private readonly options: ReplayOptions) {}

  start(_request: ModelStreamRequest, events: ModelStreamEvents): { cancel(): void } {
    const { chunkSize, intervalMs } = this.options;
    let offset = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let cancelled = false;
    const step = () => {
      timer = null;
      if (cancelled) return;
      if (offset >= this.text.length) {
        events.onDone();
        return;
      }
      const chunk = this.text.slice(offset, offset + chunkSize);
      offset += chunk.length;
      try {
        events.onChunk(chunk);
      } catch (e) {
        events.onError(e instanceof Error ? e : new Error(String(e)));
        return;
      }
      timer = setTimeout(step, intervalMs);
    };
    timer = setTimeout(step, 0);
    return {
      cancel() {
        cancelled = true;
        if (timer !== null) clearTimeout(timer);
      },
    };
  }
}

const MAX_REORDER = 16;

/** demo-server's POST /api/generate. See the header for the rules it keeps. */
export class ServerModelStream implements ModelStream {
  constructor(private readonly connection: ServerConnection, private readonly viewerId: string) {}

  start(request: ModelStreamRequest, events: ModelStreamEvents): { cancel(): void } {
    const controller = new AbortController();
    let live = true;
    let streamId: string | null = null;
    let received = "";
    let nextSeq = 1;
    const ahead = new Map<number, { offset: number; text: string }>();
    let completed = false;
    /** A `done` that came before the segments in front of it (two transports overlapping). */
    let pendingDone: { length: number } | null = null;
    // The first block of the answer is the source; a later block is not mixed into it.
    let blocks = 0;
    let sourceLength = 0;
    let closed = false;
    const parser = new FenceParser({
      prose: (text) => live && events.onProse?.(text),
      open: () => void blocks++,
      source: (text) => {
        if (!live || blocks !== 1) return;
        sourceLength += text.length;
        events.onChunk(text);
      },
      close: (complete) => {
        if (blocks === 1) closed = complete;
      },
    });
    const fail = (message: string) => {
      if (!live) return;
      live = false;
      controller.abort();
      events.onError(new Error(message));
    };
    const take = (segment: { offset: number; text: string }) => {
      if (segment.offset !== received.length) return fail(`SOURCE_GAP: a segment for offset ${segment.offset} arrived at ${received.length}`);
      received += segment.text;
      nextSeq++;
      parser.push(segment.text);
    };
    /** The server's own cancellation: the run's one end, said as what it is. */
    const cancelled = (reason: "stop" | "abandoned" | undefined) => {
      const why = reason === "abandoned" ? "the server stopped the turn: its stream was not being read" : "the turn was cancelled";
      if (!events.onCancelled) return fail(why);
      if (!live) return;
      live = false;
      controller.abort();
      events.onCancelled(why);
    };
    const finish = (length: number) => {
      if (length !== received.length) return fail(`the stream said it is complete at ${length} characters; ${received.length} arrived`);
      parser.end();
      if (!closed) return fail(blocks === 0 ? "the answer has no genui block" : "the answer's genui block was not closed");
      completed = true;
      live = false;
      events.onDone({ length: sourceLength });
    };
    const onEvent = (raw: unknown) => {
      // After the run's one terminal state (done, failed, cancelled) nothing is taken:
      // a late answer of an old poll or connection cannot append or finish again.
      if (!live) return;
      const event = raw as GenerateEvent | ({ type: "resync" } & GenerateResync);
      if (event.type === "resync") {
        // The server's log no longer reaches back to where this reader was. What it sends
        // is the whole answer so far: what was received must be its beginning, the rest is
        // taken from it (never a later segment appended behind a hole).
        if (streamId !== null && streamId !== event.streamId) return fail("SOURCE_CONFLICT: the resync is of another stream");
        streamId = event.streamId;
        if (event.offset !== event.text.length || event.text.length < received.length || event.text.slice(0, received.length) !== received) return fail("SOURCE_CONFLICT: the server's text of the stream is not a continuation of what arrived");
        const rest = event.text.slice(received.length);
        received = event.text;
        nextSeq = event.segments + 1;
        ahead.clear();
        pendingDone = null;
        if (rest) parser.push(rest);
        if (!live) return;
        if (event.state === "completed") finish(event.length ?? -1);
        else if (event.state === "cancelled") cancelled(event.reason);
        else if (event.state === "error") fail(streamEndWords(event.code) ?? event.message ?? "the turn failed");
        return;
      }
      if (event.type === "start") {
        if (streamId !== null && streamId !== event.streamId) return fail("SOURCE_CONFLICT: the response changed its stream id");
        streamId = event.streamId;
      } else if (event.type === "text") {
        // (A segment may come before `start` when two connections of the same stream
        // overlap: it is placed by its seq and offset like any other.)
        if (event.seq < nextSeq) {
          // Again: the same text is nothing new, another text is a conflict.
          if (received.slice(event.offset, event.offset + event.text.length) !== event.text) fail(`SOURCE_CONFLICT: segment ${event.seq} arrived twice with different text`);
        } else if (event.seq > nextSeq) {
          if (ahead.size >= MAX_REORDER) return fail(`SOURCE_GAP: segment ${nextSeq} is missing`);
          ahead.set(event.seq, event);
        } else {
          take(event);
          for (let next = ahead.get(nextSeq); live && next; next = ahead.get(nextSeq)) {
            ahead.delete(nextSeq);
            take(next);
          }
          if (live && pendingDone && ahead.size === 0 && pendingDone.length === received.length) finish(pendingDone.length);
        }
      } else if (event.type === "done") {
        // Ahead of segments that are still on their way (another connection has them):
        // it waits for them. It never completes a shorter text.
        if (event.length > received.length) return void (pendingDone = { length: event.length });
        if (ahead.size > 0) return fail(`the stream said it is complete at ${event.length} characters; ${received.length} arrived`);
        finish(event.length);
      } else if (event.type === "error") fail(streamEndWords(event.code) ?? event.message); // The server halted under the stream: said as that, not as a failed answer.
      else if (event.type === "cancelled") cancelled(event.reason);
    };
    this.connection
      .generate({ viewerId: this.viewerId, prompt: request.prompt, ...(request.surface ? { surface: request.surface } : {}) }, controller.signal, onEvent)
      // The response ended. Without `done` that is not a completion.
      .then(() => void (completed || fail("the stream ended before it was complete")))
      // Refused at its start with the same codes (503): the same words.
      .catch((error: unknown) => fail((error instanceof ServerError ? streamEndWords(error.code) : null) ?? (error instanceof Error ? error.message : "the stream failed")));
    return {
      cancel() {
        live = false;
        controller.abort();
      },
    };
  }
}
