/**
 * A source that arrives in pieces: the handle a host pushes chunks into, and a surface
 * (or several: a second viewer of the same block) reads from.
 *
 * The handle keeps the text of the current revision, so a surface that mounts late, or
 * mounts again, starts from everything that has arrived. It knows nothing of the
 * transport: the host's adapter (SSE, a socket, a replay) calls appendSource /
 * finishSource. Offsets are UTF-16 offsets into the text, as the session's.
 */
export type SourceStreamEvent =
  | { type: "append"; offset: number; text: string }
  | { type: "finish"; digest?: string; length?: number }
  | { type: "reset" };

export interface SourceStream {
  /** More text. Without `offset` it is appended at the end. With one, the session's
   *  rules apply: a duplicate segment is a no-op, a gap or a conflict is refused with a
   *  diagnostic (and the handle does not take the text either). */
  appendSource(text: string, offset?: number): void;
  /** The source is complete: the surfaces compile it strictly. */
  finishSource(check?: { digest?: string; length?: number }): void;
  /** Another source starts (an edit, a regeneration): a new source revision. */
  reset(): void;
  /** Everything received for the current revision. */
  readonly text: string;
  readonly finished: boolean;
  /** Grows by one with every reset(). */
  readonly revision: number;
  readonly finishCheck: { digest?: string; length?: number } | undefined;
  subscribe(listener: (event: SourceStreamEvent) => void): () => void;
}

export function createSourceStream(initial: { text?: string; finished?: boolean } = {}): SourceStream {
  let text = initial.text ?? "";
  let finished = initial.finished ?? false;
  let revision = 1;
  let finishCheck: { digest?: string; length?: number } | undefined;
  const listeners = new Set<(event: SourceStreamEvent) => void>();
  const emit = (event: SourceStreamEvent) => {
    for (const listener of [...listeners]) listener(event);
  };
  return {
    appendSource(chunk, offset) {
      if (typeof chunk !== "string") return;
      const at = offset ?? text.length;
      // The handle's text only grows by what continues it; the surfaces are told of every
      // segment, so each reports a gap, a conflict or text after the end itself.
      if (!finished && at <= text.length) {
        const known = text.slice(at, at + chunk.length);
        if (chunk.slice(0, known.length) === known) text += chunk.slice(known.length);
      }
      emit({ type: "append", offset: at, text: chunk });
    },
    finishSource(check) {
      if (!finished) {
        finished = true;
        finishCheck = check;
      }
      emit(check ? { type: "finish", ...check } : { type: "finish" });
    },
    reset() {
      text = "";
      finished = false;
      finishCheck = undefined;
      revision++;
      emit({ type: "reset" });
    },
    get text() {
      return text;
    },
    get finished() {
      return finished;
    },
    get revision() {
      return revision;
    },
    get finishCheck() {
      return finishCheck;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}
