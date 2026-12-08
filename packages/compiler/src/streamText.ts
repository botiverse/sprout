/**
 * What to draw of a message that has arrived up to `prefix`. Two things would flash
 * if the prefix were drawn as it is:
 *  - a fence line that is still arriving ("`", "``", "```gen"): it would be a
 *    paragraph, or a code block of the wrong language, for a chunk or two;
 *  - inside an open fence, the first backticks of its closing line would be code.
 * Such a last line is held back until it is complete. While a fence is open the text
 * also ends at its last non-blank line, so the block's line count tells an open fence
 * from a closed one (isGenUIFenceClosed).
 */
export function streamDisplayText(prefix: string): string {
  const lines = prefix.split("\n");
  const last = lines.pop() ?? "";
  let fence: { char: string; length: number } | null = null;
  for (const line of lines) {
    const t = line.trim();
    if (!fence) {
      const open = /^(`{3,}|~{3,})/.exec(t);
      if (open) fence = { char: open[1]![0]!, length: open[1]!.length };
    } else if (t.length >= fence.length && t === fence.char.repeat(t.length)) {
      fence = null;
    }
  }
  const t = last.trim();
  const arriving = fence
    ? t.length > 0 && t.length < fence.length && t === fence.char.repeat(t.length)
    : /^(`{1,2}|~{1,2}|(`{3,}|~{3,})[^\n]*)$/.test(t);
  const closing = fence !== null && t.length >= fence.length && t === fence.char.repeat(t.length);
  const shown = arriving ? lines.join("\n") : [...lines, last].join("\n");
  return fence && !closing ? shown.trimEnd() : shown;
}
