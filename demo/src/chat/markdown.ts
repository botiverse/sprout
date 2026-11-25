/**
 * The agent's words as Markdown: CommonMark + GFM (tables, strikethrough, task items,
 * autolinks) parsed to an mdast tree by mdast-util-from-markdown. Pure (no DOM).
 *
 * WHILE AN ANSWER STREAMS the text is cut wherever its reveal has got to, so the parser
 * is given unfinished Markdown many times a second. It tolerates that by itself (it
 * never throws), but it draws an unfinished marker as the characters it is made of:
 * `**bol` shows two asterisks until the closing pair arrives, then the line jumps.
 * `healMarkdown` closes what the last line has left open before the text is parsed
 * (`**bol` -> `**bol**`, `` `np `` -> `` `np` ``, `[label](htt` -> `label`), and leaves
 * out a last line that so far is only a marker (`-`, `1.`, `##`, `---`), so that what
 * is on the page only ever grows: no raw asterisks, backticks or brackets flashing, and
 * no paragraph that turns into a list item or a heading a moment later.
 */
import type { Nodes, Root } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";

const FENCE = /^ {0,3}(```|~~~)/;
/** A line that so far is only the beginning of a list item, a heading, a rule, a fence or a table row. */
const MARKER_ONLY = /^\s*(?:[-+*=_]+|\d{1,9}[.)]?|#{1,6}|`{1,3}|~{1,3}|>+|\|)\s*$/;

/** `text` with what its last line left open closed (see the header). For text that is still being written. */
export function healMarkdown(text: string): string {
  let fences = 0;
  for (const line of text.split("\n")) if (FENCE.test(line)) fences++;
  // Inside an open code fence everything is code as written; the parser shows it to the end.
  if (fences % 2 === 1) return text;
  const at = text.lastIndexOf("\n") + 1;
  let head = text.slice(0, at);
  let line = text.slice(at);
  if (!line) return text;
  if (MARKER_ONLY.test(line)) return head;
  // A table's first row is a paragraph of pipes until the row of dashes under it is
  // there: it is not drawn before it can be drawn as a table.
  if (line.trimStart().startsWith("|")) {
    const lines = head.split("\n");
    const before = lines[lines.length - 2] ?? "";
    const earlier = lines[lines.length - 3] ?? "";
    const row = (value: string) => value.trimStart().startsWith("|");
    if (!row(before)) return head;
    if (!row(earlier) && /^[\s|:-]*$/.test(line)) return lines.slice(0, -2).join("\n") + (lines.length > 2 ? "\n" : "");
  }
  // A link that is still being written shows its label; an address is never shown half-typed.
  line = line.replace(/!?\[([^\]\n]*)\]\([^)\n]*$/, "$1").replace(/!?\[([^\]\n]*)\]$/, "$1").replace(/!?\[([^\]\n]*)$/, "$1");
  // Inline code: an opening backtick without its partner.
  const ticks = (line.match(/`/g) ?? []).length;
  if (ticks % 2 === 1) return head + (line.endsWith("`") ? line.slice(0, -1) : `${line}\``);
  // Emphasis: markers at the very end have only begun (or are half of a closing pair).
  const bare = line.replace(/`[^`]*`/g, "");
  const trail = /[*~]+$/.exec(bare)?.[0] ?? "";
  let body = trail ? line.slice(0, line.length - trail.length) : line;
  const probe = body.replace(/`[^`]*`/g, "").replace(/^\s*[*+-]\s/, "").replace(/\s\*+\s/g, " ");
  const strong = (probe.match(/\*\*/g) ?? []).length;
  const emphasis = (probe.replace(/\*\*/g, "").match(/\*/g) ?? []).length;
  const deleted = (probe.match(/~~/g) ?? []).length;
  const close = `${emphasis % 2 ? "*" : ""}${strong % 2 ? "**" : ""}${deleted % 2 ? "~~" : ""}`;
  // Nothing is open before them: markers at the end are openers that have only begun.
  if (!close) return head + body;
  // A closing marker must touch the word before it.
  const space = /\s*$/.exec(body)![0];
  body = body.slice(0, body.length - space.length);
  return head + body + close + space;
}

/** The tree of `text`. `open`: the text is still being written (healed first). Never throws. */
export function toMarkdownAst(text: string, open = false): Root {
  const input = open ? healMarkdown(text) : text;
  try {
    return fromMarkdown(input, {
      // Indented code is off: a model's indented list items and continuation lines are not code.
      extensions: [gfm(), { disable: { null: ["codeIndented"] } }],
      mdastExtensions: [gfmFromMarkdown()],
    });
  } catch {
    return { type: "root", children: [{ type: "paragraph", children: [{ type: "text", value: input }] }] };
  }
}

/** The node the caret stands in: the last block that holds words, however deep. */
export function caretHost(root: Root): Nodes | null {
  let node: Nodes | undefined = root;
  for (;;) {
    if (!node) return null;
    if (node.type === "paragraph" || node.type === "heading" || node.type === "code" || node.type === "tableCell") return node;
    if ("children" in node && node.children.length > 0) node = node.children[node.children.length - 1] as Nodes;
    else return null;
  }
}

/** Every character a reader would see, in order (tests; the "copy" of a message). */
export function plainText(node: Nodes): string {
  if (node.type === "text" || node.type === "inlineCode" || node.type === "code" || node.type === "html") return node.value;
  if (node.type === "break") return "\n";
  if (!("children" in node)) return "";
  const parts = (node.children as Nodes[]).map(plainText);
  const blocky = node.type === "root" || node.type === "list" || node.type === "listItem" || node.type === "blockquote" || node.type === "table" || node.type === "tableRow";
  return parts.join(node.type === "tableRow" ? "\t" : blocky ? "\n" : "");
}

/** An address a link may ask the host to open: http, https or mailto, nothing else. */
export function safeLink(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" || parsed.protocol === "mailto:" ? parsed.href : null;
  } catch {
    return null;
  }
}
