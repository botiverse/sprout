/**
 * How an answer's words appear while they stream: not pasted in the lumps the network
 * brings them in, but revealed at a smooth rate that follows the network. Pure (no DOM,
 * no timers): the view feeds it arrival times and frame ticks.
 *
 * RevealScheduler: `arrive(length, now)` says how many characters exist; `tick(now)`
 * says how many may be visible. Between two ticks it advances by `rate x dt`, where
 *   rate = max(floor, backlog / tau)
 * so a small backlog is typed out at a steady, readable pace (the floor) and a large one
 * (a long poll's lump, a model that writes fast) is caught up with in about `tau`
 * whatever its size. Two hard promises on top:
 *   - nothing stays hidden longer than `maxLagMs` after it arrived;
 *   - once the stream has ended (`finish`), everything is visible within `finishMs`.
 * The position never moves back, except when the text itself got shorter (an answer
 * that was started again).
 *
 * safeBoundary: the position the view actually cuts at. Never inside a grapheme (a
 * surrogate pair, an emoji sequence, a letter and its combining marks): Intl.Segmenter
 * when the browser has it, a conservative rule otherwise. While the stream is open, a
 * last grapheme that the next piece could still extend (half a pair, a joiner, half a
 * flag) is not shown yet.
 */
export interface RevealOptions {
  /** Characters per second, at least, while there is a backlog. */
  floor: number;
  /** Seconds in which a backlog is caught up with (the reveal runs this far behind a steady stream). */
  tau: number;
  /** Nothing is hidden for longer than this after it arrived. */
  maxLagMs: number;
  /** After the stream ended, everything is visible within this. */
  finishMs: number;
}
export const REVEAL: RevealOptions = { floor: 50, tau: 0.3, maxLagMs: 800, finishMs: 250 };

export class RevealScheduler {
  private position: number;
  private target: number;
  private last: number | null = null;
  private arrivals: { at: number; target: number }[] = [];
  private endedAt: number | null = null;
  private endRate = 0;

  /** `initial`: characters that are visible from the start (text that was there before the view was). */
  constructor(initial = 0, private readonly options: RevealOptions = REVEAL) {
    this.position = initial;
    this.target = initial;
  }

  /** `length` characters exist now. */
  arrive(length: number, now: number): void {
    if (length < this.target) {
      // The text was replaced by a shorter one: what is visible cannot be more than there is.
      this.target = length;
      this.position = Math.min(this.position, length);
      this.arrivals = [];
      return;
    }
    if (length === this.target) return;
    // After a quiet time the clock starts at the arrival, with one frame's worth to show at once.
    if (this.position >= this.target) this.last = now - 16;
    this.target = length;
    this.arrivals.push({ at: now, target: length });
    if (this.endedAt !== null) this.end(now);
  }

  /** The stream has ended: what is left is shown within `finishMs`. */
  finish(now: number): void {
    if (this.endedAt === null) this.end(now);
  }
  private end(now: number): void {
    this.endedAt = now;
    this.endRate = ((this.target - this.position) / this.options.finishMs) * 1000;
    if (this.last === null || this.position >= this.target) this.last = now - 16;
  }

  /** How many characters may be visible at `now` (a real number; the view cuts at a safe boundary below it). */
  tick(now: number): number {
    const { floor, tau, maxLagMs, finishMs } = this.options;
    const dt = this.last === null ? 0 : Math.max(0, now - this.last) / 1000;
    this.last = now;
    const backlog = this.target - this.position;
    if (backlog > 0) {
      let rate = Math.max(floor, backlog / tau);
      if (this.endedAt !== null) rate = Math.max(rate, this.endRate);
      this.position = Math.min(this.target, this.position + rate * dt);
    }
    let owed = 0;
    while (this.arrivals.length && this.arrivals[0]!.at <= now - maxLagMs) owed = this.arrivals.shift()!.target;
    if (owed > this.position) this.position = Math.min(owed, this.target);
    if (this.endedAt !== null && now - this.endedAt >= finishMs) this.position = this.target;
    return this.position;
  }

  /** The view passed over characters that draw nothing (skipMarkup): they are not owed any time. */
  skipTo(position: number): void {
    this.position = Math.max(this.position, Math.min(position, this.target));
  }

  get shown(): number {
    return this.position;
  }
  /** Everything that exists is visible. */
  get idle(): boolean {
    return this.position >= this.target;
  }
}

const FENCE_LINE = /^ {0,3}(```|~~~)[^\n]*$/;
const TABLE_RULE = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;
const RULE_LINE = /^\s*([-*_]\s*){3,}$/;

/**
 * Lines of Markdown that put no character on the page (a code fence's own line, the row
 * of dashes under a table's head, a rule, an empty line) are not typed out: a reveal that
 * stands at the start of one, or inside it, goes straight to the line after it, so the
 * text does not seem to stop while invisible characters are "revealed". A table's first
 * row goes together with the row of dashes that makes it a table, and a link's address
 * (never shown) is passed over once its closing bracket is there. Only whole lines (their
 * newline has arrived) are passed over.
 */
export function skipMarkup(text: string, cut: number): number {
  for (;;) {
    const start = text.lastIndexOf("\n", cut - 1) + 1;
    // Inside a link's address, which is never shown: to its end, when that has arrived.
    const address = text.lastIndexOf("](", cut - 1);
    if (address >= start && address + 1 < cut + 1 && !text.slice(address, cut).includes(")")) {
      const close = text.slice(cut).search(/[)\n]/);
      if (close !== -1 && text[cut + close] === ")") return cut + close + 1;
    }
    const end = text.indexOf("\n", start);
    if (end === -1) return cut;
    const line = text.slice(start, end);
    const invisible = line.trim() === "" || FENCE_LINE.test(line) || RULE_LINE.test(line) || (line.includes("-") && line.includes("|") && TABLE_RULE.test(line));
    if (invisible) {
      // Inside the text of a visible line there is nothing to pass over; at or inside an invisible one, all of it.
      cut = end + 1;
      continue;
    }
    if (line.trimStart().startsWith("|")) {
      const next = text.indexOf("\n", end + 1);
      const rule = next === -1 ? "" : text.slice(end + 1, next);
      if (rule.includes("-") && TABLE_RULE.test(rule)) {
        cut = next + 1;
        continue;
      }
    }
    return cut;
  }
}

interface Segments {
  segment(text: string): Iterable<{ index: number; segment: string }>;
}
let segmenter: Segments | null | undefined;
function graphemes(): Segments | null {
  if (segmenter !== undefined) return segmenter;
  const make = (Intl as unknown as { Segmenter?: new (locale?: string, options?: { granularity: string }) => Segments }).Segmenter;
  segmenter = make ? new make(undefined, { granularity: "grapheme" }) : null;
  return segmenter;
}

const isLow = (code: number) => code >= 0xdc00 && code <= 0xdfff;
const isHigh = (code: number) => code >= 0xd800 && code <= 0xdbff;
// oxlint-disable-next-line no-misleading-character-class -- Deliberate code-point-at-a-time check for ZWJ and variation selectors.
const EXTENDS = /^[\p{M}‍︎️\u{1f3fb}-\u{1f3ff}\u{e0020}-\u{e007f}]/u;
const REGIONAL = /^[\u{1f1e6}-\u{1f1ff}]$/u;

/** Is `at` a place where `text` may be cut, by the rule used when there is no Intl.Segmenter? */
function plainBoundary(text: string, at: number): boolean {
  if (at <= 0 || at >= text.length) return true;
  if (isLow(text.charCodeAt(at)) && isHigh(text.charCodeAt(at - 1))) return false;
  if (EXTENDS.test(text.slice(at, at + 2))) return false;
  if (text.charCodeAt(at - 1) === 0x200d) return false;
  // Between two regional indicators: only after an even number of them.
  if (REGIONAL.test(text.slice(at, at + 2)) && REGIONAL.test(text.slice(at - 2, at))) {
    let count = 0;
    for (let i = at; i >= 2 && REGIONAL.test(text.slice(i - 2, i)); i -= 2) count++;
    return count % 2 === 0;
  }
  return true;
}

/** Could more text still join the last grapheme of `text`? */
function openTail(text: string): boolean {
  if (!text) return false;
  const last = text.charCodeAt(text.length - 1);
  if (isHigh(last) || last === 0x200d) return true;
  let flags = 0;
  for (let i = text.length; i >= 2 && REGIONAL.test(text.slice(i - 2, i)); i -= 2) flags++;
  return flags % 2 === 1;
}

/**
 * The largest position p with `from <= p <= limit` at which `text` may be cut. `from`
 * must be such a position itself (0, or what an earlier call returned). `final`: the
 * text is complete; else a last grapheme that may still grow is left out.
 * `useSegmenter: false` forces the rule for browsers without Intl.Segmenter (tests).
 */
export function safeBoundary(text: string, from: number, limit: number, final: boolean, useSegmenter = true): number {
  const end = Math.min(text.length, Math.floor(limit));
  if (end <= from) return Math.min(from, text.length);
  let cut = from;
  const segments = useSegmenter ? graphemes() : null;
  if (segments) {
    // Far enough past `end` that the cluster around it is whole in the window.
    const window = text.slice(from, Math.min(text.length, end + 64));
    for (const part of segments.segment(window)) {
      const stop = from + part.index + part.segment.length;
      if (stop > end) break;
      cut = stop;
    }
  } else {
    cut = end;
    while (cut > from && !plainBoundary(text, cut)) cut--;
  }
  if (!final && cut === text.length && cut > from && openTail(text)) {
    // Step back over the last grapheme.
    let back = cut - 1;
    if (segments) {
      let lastStart = from;
      for (const part of segments.segment(text.slice(from, cut))) lastStart = from + part.index;
      back = lastStart;
    } else while (back > from && !plainBoundary(text, back)) back--;
    cut = back;
  }
  return cut;
}
