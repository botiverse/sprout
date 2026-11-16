/** An agent's (or a person's) words as the page draws them: paragraphs, lists, inline code, bold. Text only. */
import { memo } from "react";
import { InlineCode, MarkdownList, MarkdownListItem, MarkdownOrderedList, MarkdownParagraph } from "@botiverse/raft-ui";
import { parseProse } from "./prose";
import type { Inline } from "./prose";

function Inlines({ inlines }: { inlines: Inline[] }) {
  return (
    <>
      {inlines.map((inline, index) =>
        // oxlint-disable-next-line react/no-array-index-key -- Parsed from one text; replaced as a whole.
        inline.kind === "code" ? <InlineCode key={index} appearance="message">{inline.text}</InlineCode> : inline.kind === "strong" ? <strong key={index}>{inline.text}</strong> : <span key={index}>{inline.text}</span>,
      )}
    </>
  );
}

export const Prose = memo(function Prose({ text }: { text: string }) {
  const blocks = parseProse(text);
  return (
    <>
      {blocks.map((block, index) => {
        // oxlint-disable-next-line react/no-array-index-key -- Parsed from one text; replaced as a whole.
        if (block.kind === "paragraph") return <MarkdownParagraph key={index}><Inlines inlines={block.inlines} /></MarkdownParagraph>;
        if (block.kind === "code") return <pre key={index} className="chat-code">{block.text}</pre>;
        const List = block.ordered ? MarkdownOrderedList : MarkdownList;
        return (
          <List key={index}>
            {block.items.map((item, at) => (
              // oxlint-disable-next-line react/no-array-index-key -- As above.
              <MarkdownListItem key={at}><Inlines inlines={item} /></MarkdownListItem>
            ))}
          </List>
        );
      })}
    </>
  );
});
