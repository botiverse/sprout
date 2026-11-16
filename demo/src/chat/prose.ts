/**
 * An agent message's text as what the page draws: prose and the places where a fenced
 * genui block stood (splitMessage), and prose as simple blocks (parseProse): paragraphs,
 * lists, inline code, bold. Pure. This is deliberately not Markdown: the agent's words
 * are text, and nothing in them becomes markup, a link or an image.
 */
import { FenceParser } from "../../../demo-server/src/fence";

export type Segment =
  | { kind: "prose"; text: string }
  /** The `index`-th genui block of the message (0 = the message's own interface). */
  | { kind: "block"; index: number; id: string | null; source: string; complete: boolean };

/** The message in order: prose, block, prose... An unclosed block (still streaming) is
 *  last and `complete: false`; its source so far is never shown as prose. */
export function splitMessage(text: string): Segment[] {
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
