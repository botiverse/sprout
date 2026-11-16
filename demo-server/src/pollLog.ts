/**
 * A sequence-numbered log of events that a client reads by long poll: "everything after
 * seq N". It is what stands behind a response that ENDS (GET ...&poll=1&after=N), for a
 * page that reaches the server through something that holds a streamed body back until
 * its end (seen with a Cloudflare quick tunnel).
 *
 * The log is a bounded ring: at most `maxEvents` entries, none older than `maxAgeMs`.
 * `floor` is the highest sequence number this log can no longer answer for (the last one
 * dropped, or the number the log was made at). A reader that asks for `after < floor`
 * has missed something that is gone, and one that asks for `after > head` has a number
 * this log never gave out (another process, another log): both get `resync` and must
 * start again the way a fresh connect does. Nothing is ever skipped silently.
 */
export interface LogEntry<T> {
  seq: number;
  event: T;
}

export type LogRead<T> = { resync: true; next: number } | { resync: false; events: LogEntry<T>[]; next: number };

export interface EventLogOptions {
  /** The next sequence number. Numbers must grow; they need not be consecutive. */
  nextSeq: () => number;
  /** The number the log starts at: nothing at or before it is in this log. */
  floor: number;
  maxEvents: number;
  maxAgeMs: number;
  now: () => number;
}

export class EventLog<T> {
  private entries: { seq: number; at: number; event: T }[] = [];
  private floorSeq: number;
  private headSeq: number;
  private readonly listeners = new Set<() => void>();

  constructor(private readonly options: EventLogOptions) {
    this.floorSeq = options.floor;
    this.headSeq = options.floor;
  }

  /** The newest sequence number given out (the floor when nothing was appended). */
  get head(): number {
    return this.headSeq;
  }
  get floor(): number {
    return this.floorSeq;
  }
  /** Held readers. */
  get waiting(): number {
    return this.listeners.size;
  }

  private trim(): void {
    const { maxEvents, maxAgeMs, now } = this.options;
    const oldest = now() - maxAgeMs;
    let drop = Math.max(0, this.entries.length - maxEvents);
    while (drop < this.entries.length && this.entries[drop]!.at < oldest) drop++;
    if (drop === 0) return;
    this.floorSeq = this.entries[drop - 1]!.seq;
    this.entries.splice(0, drop);
  }

  append(event: T): number {
    const seq = this.options.nextSeq();
    this.headSeq = seq;
    this.entries.push({ seq, at: this.options.now(), event });
    this.trim();
    this.wake();
    return seq;
  }

  read(after: number): LogRead<T> {
    this.trim();
    if (after < this.floorSeq || after > this.headSeq) return { resync: true, next: this.headSeq };
    let from = this.entries.length;
    while (from > 0 && this.entries[from - 1]!.seq > after) from--;
    return { resync: false, events: this.entries.slice(from).map(({ seq, event }) => ({ seq, event })), next: this.headSeq };
  }

  /** `wake` runs at the next append (or `wake()`), once. Returns how to stop waiting. */
  onAppend(wake: () => void): () => void {
    const once = () => {
      this.listeners.delete(once);
      wake();
    };
    this.listeners.add(once);
    return () => void this.listeners.delete(once);
  }

  /** Lets every held reader answer now (shutdown). */
  wake(): void {
    for (const listener of [...this.listeners]) listener();
  }
}
