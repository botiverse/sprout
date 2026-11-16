/**
 * An agent message's text as what the page draws: prose and the places where a fenced
 * genui block stood (splitMessage), and a PERSON's words as simple blocks (parseProse):
 * paragraphs, lists, inline code, bold; nothing else in them becomes markup. The agent's
 * words are Markdown (markdown.ts). Pure.
 */
import { FenceParser } from "../../../demo-server/src/fence";

export type Segment =
  | { kind: "prose"; text: string }
  /** The `index`-th genui block of the message (0 = the message's own interface). */
  | { kind: "block"; index: number; id: string | null; source: string; complete: boolean };

/** A last line that has no newline yet and may still become a fence line (the parser's own rule). */
function fenceTail(text: string): number {
  const start = text.lastIndexOf("\n") + 1;
  const line = text.slice(start);
  if (!line) return 0;
  const may = line.length <= 3 ? "```".startsWith(line) : line.startsWith("```") && ("```genui".startsWith(line.slice(0, 8)) || /^```[ \t\r]*$/.test(line));
  return may ? line.length : 0;
}

/** The message in order: prose, block, prose... An unclosed block (still streaming) is
 *  last and `complete: false`; its source so far is never shown as prose.
 *  `final: false`: the text is still being written. A last line that may yet turn out to
 *  be a fence is then left out, so that the prose only ever grows at its end (the view
 *  reveals it character by character) and backticks of a fence never flash as words. */
export function splitMessage(text: string, final = true): Segment[] {
  if (!final) text = text.slice(0, text.length - fenceTail(text));
  const segments: Segment[] = [];
  let blocks = 0;
  const last = () => segments[segments.length - 1];
  const parser = new FenceParser({
    prose: (t) => {
      const tail = last();
      if (tail?.kind === "prose") tail.text += t;
      else segments.push({ kind: "prose", text: t });
    },
    open: (id) => void segments.push({ kind: "block", index: blocks++, id, source: "", complete: false }),
    source: (t) => {
      const tail = last();
      if (tail?.kind === "block") tail.source += t;
    },
    close: (complete) => {
      const tail = last();
      if (tail?.kind === "block") tail.complete = complete;
    },
  });
  parser.push(text);
  parser.end();
  return segments.filter((s) => s.kind === "block" || s.text.trim() !== "");
}

export type Inline = { kind: "text" | "code" | "strong"; text: string };
export type ProseBlock =
  | { kind: "paragraph"; inlines: Inline[] }
  | { kind: "list"; ordered: boolean; items: Inline[][] }
  | { kind: "code"; text: string };

/** `code` and **bold**; everything else is text as written. */
export function parseInline(text: string): Inline[] {
  const out: Inline[] = [];
  const push = (kind: Inline["kind"], value: string) => {
    if (!value) return;
    const tail = out[out.length - 1];
    if (kind === "text" && tail?.kind === "text") tail.text += value;
    else out.push({ kind, text: value });
  };
  const pattern = /`([^`\n]+)`|\*\*([^*\n]+)\*\*/g;
  let at = 0;
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    push("text", text.slice(at, match.index));
    if (match[1] !== undefined) push("code", match[1]);
    else push("strong", match[2]!);
    at = match.index + match[0].length;
  }
  push("text", text.slice(at));
  return out;
}

const BULLET = /^\s*[-*•]\s+(.*)$/;
const NUMBER = /^\s*\d{1,3}[.)]\s+(.*)$/;
const TICKS = /^\s*```/;

export function parseProse(text: string): ProseBlock[] {
  const blocks: ProseBlock[] = [];
  let paragraph: string[] = [];
  const flush = () => {
    if (paragraph.length) blocks.push({ kind: "paragraph", inlines: parseInline(paragraph.join(" ")) });
    paragraph = [];
  };
  const lines = text.replace(/\r/g, "").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (TICKS.test(line)) {
      // A fenced block that is not a genui block: shown as code, as written.
      flush();
      const code: string[] = [];
      for (i++; i < lines.length && !TICKS.test(lines[i]!); i++) code.push(lines[i]!);
      blocks.push({ kind: "code", text: code.join("\n") });
      continue;
    }
    const bullet = BULLET.exec(line);
    const number = bullet ? null : NUMBER.exec(line);
    if (bullet || number) {
      flush();
      const ordered = number !== null;
      const tail = blocks[blocks.length - 1];
      const item = parseInline((bullet ?? number)![1]!.trim());
      if (tail?.kind === "list" && tail.ordered === ordered) tail.items.push(item);
      else blocks.push({ kind: "list", ordered, items: [item] });
      continue;
    }
    if (line.trim() === "") {
      flush();
      continue;
    }
    // A heading is a paragraph in bold: a message is not a document.
    const heading = /^\s*#{1,6}\s+(.*)$/.exec(line);
    if (heading) {
      flush();
      blocks.push({ kind: "paragraph", inlines: [{ kind: "strong", text: heading[1]!.trim() }] });
      continue;
    }
    paragraph.push(line.trim());
  }
  flush();
  return blocks;
}

/** The characters of a message's prose, all segments together: what a reveal counts. */
export function proseOf(segments: readonly Segment[]): string {
  let text = "";
  for (const segment of segments) if (segment.kind === "prose") text += segment.text;
  return text;
}

/**
 * The segments as far as `shown` characters of prose are revealed: prose is cut there,
 * and a block is there as soon as all the prose in front of it is (its own content is
 * not text and is not paced by the reveal). `tail`: the index of the prose segment the
 * reveal is in, when the last thing visible is prose.
 */
export function cutSegments(segments: readonly Segment[], shown: number): { segments: Segment[]; tail: number | null } {
  const out: Segment[] = [];
  let left = shown;
  let tail: number | null = null;
  for (const segment of segments) {
    if (segment.kind === "block") {
      if (left < 0) break;
      out.push(segment);
      tail = null;
      continue;
    }
    if (left <= 0) {
      left = -1;
      break;
    }
    if (segment.text.length <= left) {
      out.push(segment);
      left -= segment.text.length;
    } else {
      out.push({ kind: "prose", text: segment.text.slice(0, left) });
      left = -1;
    }
    tail = out.length - 1;
    if (left < 0) break;
  }
  return { segments: out, tail };
}
