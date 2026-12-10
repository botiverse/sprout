/**
 * Incremental CommonMark-compliant fence segmenter for Sprout streaming turns.
 *
 * Converts arbitrary raw LLM `text` and `reasoning` deltas into typed part lifecycle
 * events (`part.start`, `part.delta`, `part.end`) with:
 * - Zero buffering latency on normal prose lines and normal Sprout TSX code lines.
 * - Zero partial-fence leakage (` `` `, ```` ```spr ````) into Markdown or `StreamCompiler`.
 * - Exact `segmentIndex` & `surfaceId` (`${messageId}-${segmentIndex}`) parity with
 *   CommonMark fenced-block extraction, including nested/outer non-sprout code fences.
 */
import { SPROUT_STREAM_EVENT_TYPE, SPROUT_STREAM_PART_KIND } from "./types.js";
import type {
  PartDeltaEventPayload,
  PartEndEventPayload,
  PartStartEventPayload,
  SproutCodeStreamPart,
  SproutStreamEventPayload,
  SproutStreamPart,
} from "./types.js";

const SPROUT_INFO_RE = /^(?:tsx\s+sprout|jsx\s+sprout|sprout|genui)(?:\s|$)/i;
const FENCE_OPEN_RE = /^[ ]{0,3}(`{3,}|~{3,})([^\r\n]*)$/;
const FENCE_CLOSE_RE = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/;
const PARTIAL_OPEN_FENCE_RE = /^[ ]{0,3}(?:`+[^\r\n]*|~+[^\r\n]*)?$/;

function isClosingFence(line: string, fenceChar: string, fenceLen: number): boolean {
  const m = FENCE_CLOSE_RE.exec(line);
  if (!m) return false;
  const run = m[1]!;
  return run[0] === fenceChar && run.length >= fenceLen;
}

function couldBeOpeningFence(prefix: string): boolean {
  if (!PARTIAL_OPEN_FENCE_RE.test(prefix)) return false;
  // CommonMark: backtick fence info strings cannot contain backticks once the opener run ends.
  const trimmed = prefix.replace(/^[ ]{0,3}/, "");
  if (trimmed.startsWith("`")) {
    const firstNonTick = trimmed.search(/[^`]/);
    if (firstNonTick >= 3 && trimmed.slice(firstNonTick).includes("`")) {
      return false;
    }
    if (firstNonTick > 0 && firstNonTick < 3) {
      return false;
    }
  } else if (trimmed.startsWith("~")) {
    const firstNonTilde = trimmed.search(/[^~]/);
    if (firstNonTilde > 0 && firstNonTilde < 3) {
      return false;
    }
  }
  return true;
}

function couldBeClosingFence(prefix: string, fenceChar: string): boolean {
  const trimmed = prefix.replace(/^[ ]{0,3}/, "");
  if (trimmed.length === 0) return prefix.length <= 3 && /^[ ]*$/.test(prefix);
  if (!prefix.startsWith(" ".repeat(prefix.length - trimmed.length))) return false;
  if (prefix.length - trimmed.length > 3) return false;
  let i = 0;
  while (i < trimmed.length && trimmed[i] === fenceChar) i += 1;
  if (i === 0) return false;
  for (let j = i; j < trimmed.length; j += 1) {
    const ch = trimmed[j];
    if (ch !== " " && ch !== "\t") return false;
  }
  return true;
}

type SegmenterMode = "prose" | "sprout" | "other_fence";

interface MutablePart {
  kind: SproutStreamPart["kind"];
  partId: string;
  surfaceId?: string;
  segmentIndex?: number;
  content: string;
  closed: boolean;
}

export interface StreamSegmenterOptions {
  readonly messageId: string;
}

export class StreamSegmenter {
  private readonly messageId: string;
  private mode: SegmenterMode = "prose";
  private fenceChar = "`";
  private fenceLen = 3;
  private lineBuf = "";
  private emittedCurrentLine = false;
  private pendingCR = false;

  // Segment counters matching CommonMark alternating text/sprout segments.
  private segmentIndex = 0;
  private partCounter = 0;

  private activeText: MutablePart | null = null;
  private textNeedsNewline = false;
  private activeSprout: MutablePart | null = null;
  private sproutNeedsNewline = false;
  private activeReasoning: MutablePart | null = null;

  private readonly parts: MutablePart[] = [];
  private finished = false;

  constructor(options: StreamSegmenterOptions) {
    this.messageId = options.messageId;
  }

  /** Push a reasoning delta into the dedicated `reasoning` stream part. */
  pushReasoning(delta: string): SproutStreamEventPayload[] {
    if (!delta || this.finished) return [];
    const out: SproutStreamEventPayload[] = [];
    if (!this.activeReasoning) {
      const part: MutablePart = {
        kind: SPROUT_STREAM_PART_KIND.REASONING,
        partId: `${this.messageId}:reasoning:${this.partCounter++}`,
        content: "",
        closed: false,
      };
      this.activeReasoning = part;
      this.parts.push(part);
      out.push({
        type: SPROUT_STREAM_EVENT_TYPE.PART_START,
        partId: part.partId,
        kind: SPROUT_STREAM_PART_KIND.REASONING,
      } satisfies PartStartEventPayload);
    }
    const offset = this.activeReasoning.content.length;
    this.activeReasoning.content += delta;
    out.push({
      type: SPROUT_STREAM_EVENT_TYPE.PART_DELTA,
      partId: this.activeReasoning.partId,
      kind: SPROUT_STREAM_PART_KIND.REASONING,
      offset,
      delta,
    } satisfies PartDeltaEventPayload);
    return out;
  }

  /** Push a raw assistant text chunk; emits typed `text` and `sprout` part events incrementally. */
  pushText(rawChunk: string): SproutStreamEventPayload[] {
    if (!rawChunk || this.finished) return [];
    const out: SproutStreamEventPayload[] = [];

    let chunk = rawChunk;
    if (this.pendingCR) {
      this.pendingCR = false;
      if (chunk.startsWith("\n")) {
        chunk = chunk.slice(1);
      }
      this.completeLine("", out);
      if (!chunk) return out;
    }

    if (chunk.endsWith("\r")) {
      this.pendingCR = true;
      chunk = chunk.slice(0, -1);
    }
    const normalized = chunk.replace(/\r\n?/g, "\n");
    if (!normalized) return out;

    const pieces = normalized.split("\n");
    for (let i = 0; i < pieces.length - 1; i += 1) {
      this.completeLine(pieces[i]!, out);
    }
    const tail = pieces[pieces.length - 1]!;
    if (tail.length > 0) {
      this.pushPartialLine(tail, out);
    }
    return out;
  }

  /** Flush any buffered partial line and emit `part.end` for all open parts. */
  finish(): SproutStreamEventPayload[] {
    if (this.finished) return [];
    this.finished = true;
    const out: SproutStreamEventPayload[] = [];

    if (this.pendingCR) {
      this.pendingCR = false;
      this.completeLine("", out);
    } else if (this.lineBuf.length > 0 && !this.emittedCurrentLine) {
      // Complete the final line at EOF so closing fences without a trailing newline close cleanly.
      this.completeLine("", out);
    }
    this.lineBuf = "";
    this.emittedCurrentLine = false;

    if (this.activeReasoning && !this.activeReasoning.closed) {
      this.activeReasoning.closed = true;
      out.push({
        type: SPROUT_STREAM_EVENT_TYPE.PART_END,
        partId: this.activeReasoning.partId,
        kind: SPROUT_STREAM_PART_KIND.REASONING,
        closed: true,
      } satisfies PartEndEventPayload);
    }
    if (this.activeText && !this.activeText.closed) {
      this.activeText.closed = true;
      out.push({
        type: SPROUT_STREAM_EVENT_TYPE.PART_END,
        partId: this.activeText.partId,
        kind: SPROUT_STREAM_PART_KIND.TEXT,
        closed: true,
      } satisfies PartEndEventPayload);
      this.activeText = null;
    }
    if (this.activeSprout && !this.activeSprout.closed) {
      // Unclosed sprout fence at EOF (truncated/stopped): emit part.end with closed=false.
      out.push({
        type: SPROUT_STREAM_EVENT_TYPE.PART_END,
        partId: this.activeSprout.partId,
        kind: SPROUT_STREAM_PART_KIND.SPROUT,
        closed: false,
      } satisfies PartEndEventPayload);
      this.activeSprout = null;
    }
    return out;
  }

  /** Snapshot current immutable parts (ordered as emitted). */
  snapshotParts(): SproutStreamPart[] {
    return this.parts.map((p) => {
      if (p.kind === SPROUT_STREAM_PART_KIND.SPROUT) {
        return {
          kind: SPROUT_STREAM_PART_KIND.SPROUT,
          partId: p.partId,
          surfaceId: p.surfaceId!,
          segmentIndex: p.segmentIndex!,
          content: p.content,
          closed: p.closed,
        };
      }
      return {
        kind: p.kind,
        partId: p.partId,
        content: p.content,
        closed: p.closed,
      };
    });
  }

  /** Locate the sprout part at a given `segmentIndex` (for atomic auto-repair). */
  findSproutPartBySegmentIndex(segmentIndex: number): SproutCodeStreamPart | null {
    const found = this.parts.find(
      (p) => p.kind === SPROUT_STREAM_PART_KIND.SPROUT && p.segmentIndex === segmentIndex,
    );
    if (!found) return null;
    return {
      kind: SPROUT_STREAM_PART_KIND.SPROUT,
      partId: found.partId,
      surfaceId: found.surfaceId!,
      segmentIndex: found.segmentIndex!,
      content: found.content,
      closed: found.closed,
    };
  }

  private ensureTextPart(out: SproutStreamEventPayload[]): MutablePart {
    if (this.activeText) return this.activeText;
    const part: MutablePart = {
      kind: SPROUT_STREAM_PART_KIND.TEXT,
      partId: `${this.messageId}:text:${this.partCounter++}`,
      segmentIndex: this.segmentIndex,
      content: "",
      closed: false,
    };
    this.activeText = part;
    this.textNeedsNewline = false;
    this.parts.push(part);
    out.push({
      type: SPROUT_STREAM_EVENT_TYPE.PART_START,
      partId: part.partId,
      kind: SPROUT_STREAM_PART_KIND.TEXT,
      segmentIndex: this.segmentIndex,
    } satisfies PartStartEventPayload);
    return part;
  }

  private closeActiveText(out: SproutStreamEventPayload[]): void {
    if (!this.activeText) return;
    this.activeText.closed = true;
    out.push({
      type: SPROUT_STREAM_EVENT_TYPE.PART_END,
      partId: this.activeText.partId,
      kind: SPROUT_STREAM_PART_KIND.TEXT,
      closed: true,
    } satisfies PartEndEventPayload);
    this.activeText = null;
    this.textNeedsNewline = false;
    this.segmentIndex += 1;
  }

  private emitTextDelta(delta: string, out: SproutStreamEventPayload[]): void {
    if (!delta) return;
    const part = this.ensureTextPart(out);
    const offset = part.content.length;
    part.content += delta;
    out.push({
      type: SPROUT_STREAM_EVENT_TYPE.PART_DELTA,
      partId: part.partId,
      kind: SPROUT_STREAM_PART_KIND.TEXT,
      offset,
      delta,
    } satisfies PartDeltaEventPayload);
  }

  private emitSproutDelta(delta: string, out: SproutStreamEventPayload[]): void {
    if (!delta || !this.activeSprout) return;
    const offset = this.activeSprout.content.length;
    this.activeSprout.content += delta;
    out.push({
      type: SPROUT_STREAM_EVENT_TYPE.PART_DELTA,
      partId: this.activeSprout.partId,
      kind: SPROUT_STREAM_PART_KIND.SPROUT,
      offset,
      delta,
    } satisfies PartDeltaEventPayload);
  }

  private openSproutPart(out: SproutStreamEventPayload[]): void {
    const segIdx = this.segmentIndex;
    const surfaceId = `${this.messageId}-${segIdx}`;
    const part: MutablePart = {
      kind: SPROUT_STREAM_PART_KIND.SPROUT,
      partId: `${this.messageId}:sprout:${this.partCounter++}`,
      surfaceId,
      segmentIndex: segIdx,
      content: "",
      closed: false,
    };
    this.activeSprout = part;
    this.sproutNeedsNewline = false;
    this.parts.push(part);
    out.push({
      type: SPROUT_STREAM_EVENT_TYPE.PART_START,
      partId: part.partId,
      kind: SPROUT_STREAM_PART_KIND.SPROUT,
      surfaceId,
      segmentIndex: segIdx,
    } satisfies PartStartEventPayload);
  }

  private closeActiveSprout(out: SproutStreamEventPayload[]): void {
    if (!this.activeSprout) return;
    this.activeSprout.closed = true;
    out.push({
      type: SPROUT_STREAM_EVENT_TYPE.PART_END,
      partId: this.activeSprout.partId,
      kind: SPROUT_STREAM_PART_KIND.SPROUT,
      closed: true,
    } satisfies PartEndEventPayload);
    this.activeSprout = null;
    this.sproutNeedsNewline = false;
    this.segmentIndex += 1;
  }

  private completeLine(suffix: string, out: SproutStreamEventPayload[]): void {
    if (this.emittedCurrentLine) {
      if (this.mode === "sprout") {
        this.emitSproutDelta(suffix, out);
        this.sproutNeedsNewline = true;
      } else {
        this.emitTextDelta(suffix, out);
        this.textNeedsNewline = true;
      }
      this.lineBuf = "";
      this.emittedCurrentLine = false;
      return;
    }

    const fullLine = this.lineBuf + suffix;
    this.lineBuf = "";

    if (this.mode === "prose") {
      const openMatch = FENCE_OPEN_RE.exec(fullLine);
      if (openMatch) {
        const fenceRun = openMatch[1]!;
        const fChar = fenceRun[0]!;
        const fLen = fenceRun.length;
        const info = openMatch[2]!.trim();
        if (!(fChar === "`" && info.includes("`"))) {
          if (SPROUT_INFO_RE.test(info)) {
            this.closeActiveText(out);
            this.fenceChar = fChar;
            this.fenceLen = fLen;
            this.mode = "sprout";
            this.openSproutPart(out);
            return;
          }
          // Non-sprout code fence: emit verbatim as text until matching close fence.
          this.fenceChar = fChar;
          this.fenceLen = fLen;
          this.mode = "other_fence";
          this.appendFullTextLine(fullLine, out);
          return;
        }
      }
      this.appendFullTextLine(fullLine, out);
      return;
    }

    if (this.mode === "sprout") {
      if (isClosingFence(fullLine, this.fenceChar, this.fenceLen)) {
        this.closeActiveSprout(out);
        this.mode = "prose";
        return;
      }
      const prefix = this.sproutNeedsNewline ? "\n" : "";
      this.emitSproutDelta(prefix + fullLine, out);
      this.sproutNeedsNewline = true;
      return;
    }

    // mode === "other_fence"
    this.appendFullTextLine(fullLine, out);
    if (isClosingFence(fullLine, this.fenceChar, this.fenceLen)) {
      this.mode = "prose";
    }
  }

  private appendFullTextLine(fullLine: string, out: SproutStreamEventPayload[]): void {
    if (!this.activeText && fullLine.length === 0) {
      // Preserve leading blank lines as text once any non-empty content exists, matching
      // parseMessageSegments which splits by "\n" and joins textLines.
      const prefix = this.textNeedsNewline ? "\n" : "";
      if (prefix) {
        this.emitTextDelta(prefix, out);
      } else {
        this.textNeedsNewline = true;
      }
      return;
    }
    const prefix = this.textNeedsNewline ? "\n" : "";
    this.emitTextDelta(prefix + fullLine, out);
    this.textNeedsNewline = true;
  }

  private pushPartialLine(piece: string, out: SproutStreamEventPayload[]): void {
    if (this.emittedCurrentLine) {
      if (this.mode === "sprout") {
        this.emitSproutDelta(piece, out);
      } else {
        this.emitTextDelta(piece, out);
      }
      return;
    }

    this.lineBuf += piece;
    const mayBeFence =
      this.mode === "prose"
        ? couldBeOpeningFence(this.lineBuf)
        : couldBeClosingFence(this.lineBuf, this.fenceChar);
    if (mayBeFence) return;

    this.flushBufferedLineAsContent(out);
    this.lineBuf = "";
    this.emittedCurrentLine = true;
  }

  private flushBufferedLineAsContent(out: SproutStreamEventPayload[]): void {
    if (this.mode === "sprout") {
      const prefix = this.sproutNeedsNewline ? "\n" : "";
      this.emitSproutDelta(prefix + this.lineBuf, out);
      this.sproutNeedsNewline = false;
      return;
    }
    const prefix = this.textNeedsNewline ? "\n" : "";
    this.emitTextDelta(prefix + this.lineBuf, out);
    this.textNeedsNewline = false;
  }
}
