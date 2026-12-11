/**
 * Unified CommonMark-compliant fenced code-block parser shared by both
 * `@sprout-build/playground` server (`server.ts`) and web client (`ChannelPane.tsx`).
 *
 * Guarantees:
 * - Single source of truth for `surfaceId` (`${messageId}-${segmentIndex}`) indexing.
 * - Handles CRLF (`\r\n`), indented fences (0–3 spaces), and variable-length backtick/tilde
 *   fences (` ````sprout ... ``` ... ```` `).
 * - Never falsely extracts a ` ```sprout ` snippet nested inside an outer markdown/code fence.
 * - Trims the single trailing newline immediately following a closing fence so empty trailing
 *   markdown segments are not emitted.
 */

export interface ParsedMessageSegment {
  readonly kind: "text" | "sprout";
  readonly content: string;
  readonly closed: boolean;
}

const SPROUT_INFO_RE = /^(?:tsx\s+sprout|jsx\s+sprout|sprout|genui)(?:\s|$)/i;
const FENCE_OPEN_RE = /^[ ]{0,3}(`{3,}|~{3,})([^\r\n]*)$/;

function isClosingFence(line: string, fenceChar: string, fenceLen: number): boolean {
  const m = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
  if (!m) return false;
  const run = m[1]!;
  return run[0] === fenceChar && run.length >= fenceLen;
}

/**
 * Splits a chat message into alternating `"text"` and `"sprout"` segments while respecting
 * outer non-sprout markdown code fences and nested backtick literals.
 */
export function parseMessageSegments(rawText: string): ParsedMessageSegment[] {
  const text = rawText.replace(/\r\n?/g, "\n");
  if (!text) return [];

  const lines = text.split("\n");
  const segments: ParsedMessageSegment[] = [];
  let textLines: string[] = [];

  const flushText = () => {
    if (textLines.length === 0) return;
    const joined = textLines.join("\n");
    if (joined.length > 0) {
      segments.push({ kind: "text", content: joined, closed: true });
    }
    textLines = [];
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const openMatch = FENCE_OPEN_RE.exec(line);
    if (!openMatch) {
      textLines.push(line);
      i += 1;
      continue;
    }

    const fenceRun = openMatch[1]!;
    const fenceChar = fenceRun[0]!;
    const fenceLen = fenceRun.length;
    const info = openMatch[2]!.trim();

    // CommonMark: backtick fence info strings cannot contain backticks.
    if (fenceChar === "`" && info.includes("`")) {
      textLines.push(line);
      i += 1;
      continue;
    }

    if (SPROUT_INFO_RE.test(info)) {
      flushText();
      const codeLines: string[] = [];
      let closed = false;
      i += 1;
      while (i < lines.length) {
        const inner = lines[i]!;
        if (isClosingFence(inner, fenceChar, fenceLen)) {
          closed = true;
          i += 1;
          break;
        }
        codeLines.push(inner);
        i += 1;
      }
      segments.push({
        kind: "sprout",
        content: codeLines.join("\n"),
        closed,
      });
      continue;
    }

    // Non-sprout code fence: consume verbatim as text until matching closing fence so any
    // quoted ```sprout inside ```markdown / ```tsx documentation is NOT extracted as a live card.
    textLines.push(line);
    i += 1;
    while (i < lines.length) {
      const inner = lines[i]!;
      textLines.push(inner);
      i += 1;
      if (isClosingFence(inner, fenceChar, fenceLen)) {
        break;
      }
    }
  }

  flushText();
  return segments;
}

/**
 * Extracts the exact Sprout source for `segmentIndex` (matching `parseMessageSegments` indices).
 */
export function extractSproutSegment(rawText: string, segmentIndex: number): string | null {
  if (!Number.isInteger(segmentIndex) || segmentIndex < 0) return null;
  const segments = parseMessageSegments(rawText);
  const hit = segments[segmentIndex];
  return hit && hit.kind === "sprout" ? hit.content : null;
}

function chooseSafeFence(source: string): string {
  let longest = 2;
  for (const m of source.matchAll(/`+/g)) {
    if (m[0].length > longest) longest = m[0].length;
  }
  return "`".repeat(longest + 1);
}

/**
 * Replaces the `sprout` fenced block at `segmentIndex` with `nextSource`, preserving all
 * surrounding prose and any other segments cleanly.
 */
export function replaceSproutSegment(rawText: string, segmentIndex: number, nextSource: string): string {
  const segments = parseMessageSegments(rawText);
  const target = segments[segmentIndex];
  if (!target || target.kind !== "sprout") return rawText;
  const cleanSource = nextSource.replace(/\r\n?/g, "\n").trim();
  const parts = segments.map((seg, idx) => {
    if (seg.kind === "text") return seg.content;
    const body = idx === segmentIndex ? cleanSource : seg.content;
    const fence = chooseSafeFence(body);
    return `${fence}sprout\n${body}\n${fence}`;
  });
  return parts.join("\n");
}
