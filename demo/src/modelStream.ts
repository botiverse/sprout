/**
 * Where a block's source comes from, as the page sees it. A ModelStream turns "give me
 * a block" into chunks of source text; the page pushes them into a SourceStream handle
 * (@genui/renderer-react), which is all the surfaces know about.
 *
 * This step has ONE implementation: ReplayModelStream, which cuts a text the page
 * already has into chunks on a timer. It is not a model and not a network stream: it
 * shows what the pipeline does with partial source, nothing about a real API's chunk
 * boundaries, pauses, reconnects or errors.
 *
 * TODO(real streaming API): an implementation that calls a model API with streaming
 * (SSE / fetch body reader), keeps a UTF-8 decoder across network chunks
 * (TextDecoder with { stream: true }), cuts the fenced block out of the message text
 * as it arrives, maps the API's stop / error / abort to onDone / onError, and resends
 * from an offset after a reconnect (SourceStream.appendSource(text, offset) answers a
 * duplicate segment with a no-op and a gap with SOURCE_GAP). It needs credentials and a
 * server-side proxy; neither exists in this demo.
 */
export interface ModelStreamEvents {
  /** The next piece of source text, in order. */
  onChunk(text: string): void;
  /** The source is complete. */
  onDone(): void;
  onError(error: Error): void;
}

export interface ModelStreamRequest {
  /** What to generate. The replay implementation ignores it. */
  prompt: string;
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
