/**
 * Cuts fenced blocks out of a message text as it arrives. Pure; the page uses it too.
 *
 * The format: a line that is exactly "```genui" or "```genui id=<id>" opens a block,
 * the next line that is exactly "```" closes it. Everything else is prose. Text is
 * handed on as soon as it cannot be part of a fence line any more: source characters
 * are not held back until their line ends, only a line that so far looks like a fence.
 */
import { SURFACE_ID } from "./wire";

export interface FenceEvents {
  prose?(text: string): void;
  /** A block opens. `id` is null when the info string has none (or an id that is not valid). */
  open?(id: string | null): void;
  /** The next piece of the open block's source, in order. */
  source?(text: string): void;
  /** The block closed (`complete`), or the text ended inside it. */
  close?(complete: boolean): void;
}

const OPEN = /^```genui(?:[ \t]+id=(\S+))?[ \t]*$/;
const CLOSE = /^```[ \t]*$/;

export class FenceParser {
  private line = "";
  /** Characters of `line` already handed on. */
  private emitted = 0;
  private inside = false;

  constructor(private readonly events: FenceEvents) {}

  push(text: string): void {
    for (let i = 0; i < text.length; ) {
      const newline = text.indexOf("\n", i);
      if (newline === -1) {
        this.line += text.slice(i);
        this.flushPartial();
        return;
      }
      this.line += text.slice(i, newline);
      this.endLine();
      i = newline + 1;
    }
  }

  /** The text is complete. */
  end(): void {
    if (this.line.length > 0) {
      const line = this.line.replace(/\r$/, "");
      if (this.inside && CLOSE.test(line) && this.emitted === 0) {
        this.inside = false;
        this.events.close?.(true);
      } else if (!this.inside && OPEN.test(line) && this.emitted === 0) {
        // A fence line as the very last thing: an empty, unfinished block.
        this.events.open?.(idOf(line));
        this.events.close?.(false);
      } else this.emit(this.line.slice(this.emitted));
    }
    this.line = "";
    this.emitted = 0;
    if (this.inside) {
      this.inside = false;
      this.events.close?.(false);
    }
  }

  private emit(text: string): void {
    if (!text) return;
    if (this.inside) this.events.source?.(text);
    else this.events.prose?.(text);
  }

  /** Could this unfinished line still become a fence line? */
  private mayBeFence(): boolean {
    const line = this.line;
    if (line.length <= 3) return "```".startsWith(line);
    if (!line.startsWith("```")) return false;
    // Inside, only a bare ``` (with trailing blanks) closes; outside, ```genui ... opens.
    return this.inside ? /^```[ \t\r]*$/.test(line) : "```genui".startsWith(line.slice(0, 8)) && line.length <= 8 + 4 + 200;
  }

  private flushPartial(): void {
    if (this.emitted === 0 && this.mayBeFence()) return;
    this.emit(this.line.slice(this.emitted));
    this.emitted = this.line.length;
  }

  private endLine(): void {
    const line = this.line.replace(/\r$/, "");
    if (this.emitted === 0 && !this.inside && OPEN.test(line)) {
      this.inside = true;
      this.events.open?.(idOf(line));
    } else if (this.emitted === 0 && this.inside && CLOSE.test(line)) {
      this.inside = false;
      this.events.close?.(true);
    } else {
      this.emit(this.line.slice(this.emitted) + "\n");
    }
    this.line = "";
    this.emitted = 0;
  }
}

function idOf(line: string): string | null {
  const id = OPEN.exec(line)?.[1];
  return id !== undefined && SURFACE_ID.test(id) ? id : null;
}

export interface FencedBlock {
  id: string | null;
  source: string;
  complete: boolean;
}

/** A whole text at once: its prose and its blocks. */
export function parseFences(text: string): { prose: string; blocks: FencedBlock[] } {
  let prose = "";
  const blocks: FencedBlock[] = [];
  const parser = new FenceParser({
    prose: (t) => void (prose += t),
    open: (id) => void blocks.push({ id, source: "", complete: false }),
    source: (t) => void (blocks[blocks.length - 1]!.source += t),
    close: (complete) => void (blocks[blocks.length - 1]!.complete = complete),
  });
  parser.push(text);
  parser.end();
  return { prose, blocks };
}
