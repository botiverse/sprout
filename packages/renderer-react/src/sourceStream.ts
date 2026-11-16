/**
 * A source that arrives in pieces: the handle a host pushes chunks into, and a surface
 * (or several: a second viewer of the same block) reads from.
 *
 * The handle keeps the text of the current revision, so a surface that mounts late, or
 * mounts again, starts from everything that has arrived. It knows nothing of the
 * transport: the host's adapter (SSE, a socket, long polls, a replay) calls its methods.
 * Offsets are UTF-16 offsets into the text, as the session's.
 *
 * A revision has ONE end (ruling 15(2)):
 *   - `finishSource`: the transport's EXPLICIT completion. Nothing else finishes a
 *     source: not the end of a response, not a timeout, not a cancel;
 *   - `cancel`: it was stopped (a person's Stop, the server's cancellation);
 *   - `fail`: it broke (a network error, a deadline, the response ended without the
 *     completion).
 * After `cancel` / `fail` the revision is terminal: the surfaces show its last preview
 * as a read-only picture with the status "cancelled" / "error" (never "still being
 * generated", never the finished interface), and text or a completion that arrives
 * afterwards is not taken. Only `reset()` / `start()` (a new revision) goes on.
 *
 * `start()` is how a transport adapter should write: it begins a new revision and
 * returns a writer BOUND to it. Once the handle has moved on to another revision (a new
 * run was started) or the revision has ended, every call of the old writer does nothing
 * and returns false: a late event of an old stream cannot append to, finish, cancel or
 * fail a new one.
 *
 * WHICH SOURCE REVISION a run is (SourceBinding). Two numbers, never mixed:
 *   - `revision` (handle, run): the handle's own count of its runs. Local, starts at 1
 *     with every handle, says nothing to anyone else;
 *   - `sourceRevision`: the HOST's revision of the source the run carries, bound when the
 *     run starts (`start({ sourceRevision })`, `reset(...)`, `createSourceStream({
 *     sourceRevision })`) and fixed for the run: appends, the completion, a cancel and
 *     every late call belong to the run they were made on and are never relabelled to
 *     the revision the host has moved on to.
 * A run is one of three things:
 *   - `sourceRevision: 7`: the host's revision 7. A surface passes the number UNCHANGED
 *     to the session; frames, effects and results carry 7;
 *   - no binding: a PREVIEW of a source that has no revision yet (the host does not know
 *     it while the text is generated). A surface draws it and lets a person try it, and
 *     sends nothing: no shared-state proposal, no action, no link. It is completed by
 *     `publish(n)` (or by any new run bound to a number): the same text as a NEW run
 *     that is revision n, which a surface runs as a new program bound to n. The
 *     preview's frames are never relabelled;
 *   - `sourceRevision: "local"`: the surface numbers the revisions itself and sends
 *     effects under those numbers. Only for a host WITHOUT a source authority (a lab, a
 *     test, a document page): against an authoritative host such numbers are wrong.
 *
 * RE-ENTRANCY. Listeners are called synchronously, and a listener may call the handle
 * (a surface's callback that starts the next run). Two rules keep a run's steps on that
 * run:
 *   - an event is OF the run that was current when it was made. Once a listener has
 *     moved the handle to another run, the listeners that have not been told yet are not
 *     told that event any more: they got the new run's `reset` (and what followed)
 *     already, and an old run's text or end after that would be read as the new run's;
 *   - a method of several steps (`start`, `publish`) holds the number of the run IT made
 *     and looks again after every notification: when that run has been replaced it stops
 *     and touches nothing of the replacer (`publish` returns false; the writer `start`
 *     returns is the replaced run's and is not live).
 */
/** A run's source revision: the host's number, "local" (surface-numbered, no authority), or none (a preview). */
export type SourceBinding = number | "local" | undefined;
export type SourceStreamEvent =
  | { type: "append"; offset: number; text: string }
  | { type: "finish"; digest?: string; length?: number }
  | { type: "cancelled"; message?: string }
  | { type: "error"; message: string }
  /** A new run began; `sourceRevision` is ITS binding (absent: a preview). */
  | { type: "reset"; sourceRevision?: number | "local" };

/** "open": text may still arrive. The other three are terminal for the revision. */
export type SourceStreamState = "open" | "finished" | "cancelled" | "error";

/** A writer bound to one revision of a handle (SourceStream.start). */
export interface SourceRun {
  /** The handle's local count of this run (not a source revision). */
  readonly revision: number;
  /** The run's binding, fixed when it started. */
  readonly sourceRevision: SourceBinding;
  /** The handle is still on this revision and it has not ended. */
  readonly live: boolean;
  /** Each returns false (and does nothing) when the run is no longer live. */
  appendSource(text: string, offset?: number): boolean;
  finishSource(check?: { digest?: string; length?: number }): boolean;
  cancel(message?: string): boolean;
  fail(message: string): boolean;
}

export interface SourceStream {
  /** More text. Without `offset` it is appended at the end. With one, the session's
   *  rules apply: a duplicate segment is a no-op, a gap or a conflict is refused with a
   *  diagnostic (and the handle does not take the text either). After the revision ended
   *  the handle takes nothing; the surfaces are still told and say so (SOURCE_ABANDONED). */
  appendSource(text: string, offset?: number): void;
  /** The source is complete: the surfaces compile it strictly. On a cancelled / failed
   *  revision it finishes nothing (the surfaces report SOURCE_ABANDONED). */
  finishSource(check?: { digest?: string; length?: number }): void;
  /** The unfinished revision was stopped and will not be completed. Nothing happens when it has already ended. */
  cancel(message?: string): void;
  /** The unfinished revision's transport failed. Nothing happens when it has already ended. */
  fail(message: string): void;
  /** Another source starts (an edit, a regeneration): a new run, with its binding (none: a preview). */
  reset(binding?: { sourceRevision?: number | "local" }): void;
  /** reset(binding), and a writer bound to the new run (see the header). */
  start(binding?: { sourceRevision?: number | "local" }): SourceRun;
  /**
   * The source of the current run has been published as the host's revision
   * `sourceRevision`: a NEW run bound to it, holding the same text, finished (with the
   * same completion check, or `check`). For a finished preview run; it also re-binds a
   * finished run of another binding. Returns false and does nothing when the current run
   * is not finished (an open, cancelled or failed run has no source to publish) or
   * `sourceRevision` is not an integer >= 0. Also false when a listener replaced the
   * run of this publication while it was being made (it started another run from a
   * notification): the publication stops there and the other run is left as it is.
   */
  publish(sourceRevision: number, check?: { digest?: string; length?: number }): boolean;
  /** The binding of the current run (see the header). */
  readonly sourceRevision: SourceBinding;
  /** Everything received for the current revision. */
  readonly text: string;
  readonly finished: boolean;
  readonly state: SourceStreamState;
  /** The message of cancel() / fail(), when the state is "cancelled" / "error". */
  readonly message: string | undefined;
  /** The handle's local run count: grows by one with every reset(). NOT a source revision. */
  readonly revision: number;
  readonly finishCheck: { digest?: string; length?: number } | undefined;
  subscribe(listener: (event: SourceStreamEvent) => void): () => void;
}

export function createSourceStream(initial: { text?: string; finished?: boolean; sourceRevision?: number | "local" } = {}): SourceStream {
  let text = initial.text ?? "";
  let binding: SourceBinding = initial.sourceRevision;
  let state: SourceStreamState = initial.finished ? "finished" : "open";
  let message: string | undefined;
  let revision = 1;
  let finishCheck: { digest?: string; length?: number } | undefined;
  const listeners = new Set<(event: SourceStreamEvent) => void>();
  const emit = (event: SourceStreamEvent) => {
    // The event is of the run that is current now (a reset's: the run it began).
    const of = revision;
    for (const listener of [...listeners]) {
      // A listener moved the handle on: the rest have the new run's events already.
      if (revision !== of) return;
      listener(event);
    }
  };
  /** A new run; returns ITS number (after the notification the handle may be on a later one). */
  const begin = (next: { sourceRevision?: number | "local" } | undefined): number => {
    text = "";
    state = "open";
    message = undefined;
    finishCheck = undefined;
    const mine = ++revision;
    binding = next?.sourceRevision;
    emit(binding === undefined ? { type: "reset" } : { type: "reset", sourceRevision: binding });
    return mine;
  };
  const end = (next: "cancelled" | "error", why: string | undefined): void => {
    if (state !== "open") return;
    state = next;
    message = why;
    emit(next === "cancelled" ? (why === undefined ? { type: "cancelled" } : { type: "cancelled", message: why }) : { type: "error", message: why ?? "the stream failed" });
  };
  const stream: SourceStream = {
    appendSource(chunk, offset) {
      if (typeof chunk !== "string") return;
      const at = offset ?? text.length;
      // The handle's text only grows by what continues it; the surfaces are told of every
      // segment, so each reports a gap, a conflict or text after the end itself.
      if (state === "open" && at <= text.length) {
        const known = text.slice(at, at + chunk.length);
        if (chunk.slice(0, known.length) === known) text += chunk.slice(known.length);
      }
      emit({ type: "append", offset: at, text: chunk });
    },
    finishSource(check) {
      if (state === "open") {
        state = "finished";
        finishCheck = check;
      }
      emit(check ? { type: "finish", ...check } : { type: "finish" });
    },
    cancel(why) {
      end("cancelled", why);
    },
    fail(why) {
      end("error", why);
    },
    reset(next) {
      begin(next);
    },
    publish(sourceRevision, check) {
      if (state !== "finished" || !Number.isSafeInteger(sourceRevision) || sourceRevision < 0) return false;
      const published = text;
      const completion = check ?? finishCheck;
      // Every step is of the run made here. A listener may start another run from inside
      // a notification: then this publication is over, and the other run is not written to.
      const mine = begin({ sourceRevision });
      const still = () => revision === mine && state === "open";
      if (!still()) return false;
      stream.appendSource(published, 0);
      if (!still()) return false;
      stream.finishSource(completion);
      return true;
    },
    start(next) {
      const bound = next?.sourceRevision;
      // The run made here, also when a listener replaced it before this returns (the
      // writer is then that replaced run's: not live, and never the replacer's).
      const mine = begin(next);
      const live = () => revision === mine && state === "open";
      const when = (run: () => void): boolean => {
        if (!live()) return false;
        run();
        return true;
      };
      return {
        revision: mine,
        sourceRevision: bound,
        get live() {
          return live();
        },
        appendSource: (chunk, offset) => when(() => stream.appendSource(chunk, offset)),
        finishSource: (check) => when(() => stream.finishSource(check)),
        cancel: (why) => when(() => stream.cancel(why)),
        fail: (why) => when(() => stream.fail(why)),
      };
    },
    get text() {
      return text;
    },
    get finished() {
      return state === "finished";
    },
    get state() {
      return state;
    },
    get message() {
      return message;
    },
    get revision() {
      return revision;
    },
    get sourceRevision() {
      return binding;
    },
    get finishCheck() {
      return finishCheck;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
  return stream;
}
