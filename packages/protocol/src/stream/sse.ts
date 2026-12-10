/**
 * WHATWG / RFC 8895 Server-Sent Events (SSE) wire encoder & incremental parser
 * for `SproutStreamEvent`. Zero external dependencies.
 */
import type { SproutStreamEvent } from "./types.js";

/** Encode a single sequenced `SproutStreamEvent` as a standard SSE frame with `id:` cursor. */
export function formatSseEvent(event: SproutStreamEvent): string {
  return `id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

/** Encode an SSE comment line (used as proxy/tunnel keepalive heartbeat). */
export function formatSseComment(comment = "keepalive"): string {
  const safe = comment.replace(/[\r\n]+/g, " ");
  return `: ${safe}\n\n`;
}

/** Parse a `Last-Event-ID` header or `?after=` cursor into a safe non-negative integer sequence. */
export function parseLastEventId(raw: string | null | undefined): number {
  if (typeof raw !== "string") return 0;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return 0;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
}

export interface ParsedSseFrame {
  readonly id?: string;
  readonly event?: string;
  readonly data: string;
}

/**
 * Incremental SSE frame parser tolerant of arbitrary chunk boundaries, CRLF/LF/CR,
 * multi-line `data:` blocks, and `: comment` heartbeats.
 */
export class SseLineParser {
  private buffer = "";
  private pendingCR = false;
  private curId: string | undefined;
  private curEvent: string | undefined;
  private curData: string[] = [];

  push(chunk: string): ParsedSseFrame[] {
    if (!chunk) return [];
    let text = chunk;
    if (this.pendingCR) {
      this.pendingCR = false;
      if (text.startsWith("\n")) text = text.slice(1);
      const frames: ParsedSseFrame[] = [];
      this.processLine(this.buffer, frames);
      this.buffer = "";
      if (!text) return frames;
      return [...frames, ...this.push(text)];
    }

    if (text.endsWith("\r")) {
      this.pendingCR = true;
      text = text.slice(0, -1);
    }
    const normalized = text.replace(/\r\n?/g, "\n");
    const frames: ParsedSseFrame[] = [];
    const lines = normalized.split("\n");
    for (let i = 0; i < lines.length - 1; i += 1) {
      const fullLine = this.buffer + lines[i]!;
      this.buffer = "";
      this.processLine(fullLine, frames);
    }
    this.buffer += lines[lines.length - 1]!;
    return frames;
  }

  /** Flush any trailing frame when the underlying stream ends. */
  finish(): ParsedSseFrame[] {
    const frames: ParsedSseFrame[] = [];
    if (this.pendingCR) {
      this.pendingCR = false;
      this.processLine(this.buffer, frames);
      this.buffer = "";
    } else if (this.buffer.length > 0) {
      this.processLine(this.buffer, frames);
      this.buffer = "";
    }
    this.dispatchCurrent(frames);
    return frames;
  }

  private processLine(line: string, out: ParsedSseFrame[]): void {
    if (line === "") {
      this.dispatchCurrent(out);
      return;
    }
    if (line.startsWith(":")) {
      // SSE comment (keepalive).
      return;
    }
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);

    if (field === "data") {
      this.curData.push(value);
    } else if (field === "event") {
      this.curEvent = value;
    } else if (field === "id" && !value.includes("\0")) {
      this.curId = value;
    }
  }

  private dispatchCurrent(out: ParsedSseFrame[]): void {
    if (this.curData.length === 0) {
      this.curEvent = undefined;
      return;
    }
    out.push({
      ...(this.curId !== undefined ? { id: this.curId } : {}),
      ...(this.curEvent !== undefined ? { event: this.curEvent } : {}),
      data: this.curData.join("\n"),
    });
    this.curData = [];
    this.curEvent = undefined;
  }
}

/** Decode a parsed SSE frame into a `SproutStreamEvent`, returning `null` if invalid. */
export function decodeSseSproutEvent(frame: ParsedSseFrame): SproutStreamEvent | null {
  try {
    const parsed = JSON.parse(frame.data) as Partial<SproutStreamEvent> | null;
    if (!parsed || typeof parsed !== "object") return null;
    if (typeof parsed.type !== "string" || typeof parsed.streamId !== "string") return null;
    const seq =
      typeof parsed.seq === "number" && Number.isSafeInteger(parsed.seq) && parsed.seq > 0
        ? parsed.seq
        : parseLastEventId(frame.id);
    if (seq <= 0) return null;
    return { ...(parsed as SproutStreamEvent), seq };
  } catch {
    return null;
  }
}
