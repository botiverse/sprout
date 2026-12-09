/**
 * The agent's words, drawn from their Markdown tree (markdown.ts): headings, emphasis,
 * lists (nested, task items), links, inline code, code blocks with a copy button, block
 * quotes, tables. Text only: an image is its description as a link, raw HTML is shown as
 * the characters it is, and a link does not navigate: it asks the host (`onLink`), which
 * decides (the page asks the reader first).
 *
 * `open`: the text is cut where the reveal has got to (healed before parsing, see
 * markdown.ts). `caret`: the place of the next character is marked after the last word.
 * Blocks are keyed by their position, so a paragraph that grows is the same element from
 * frame to frame and only its last text node changes.
 */
import { createElement, memo, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { ScrollArea } from "@pika-lab/react";
import type { Code, Nodes, PhrasingContent, RootContent, Table } from "mdast";
import { CheckIcon, CopyIcon } from "./icons";
import { caretHost, safeLink, toMarkdownAst } from "./markdown";

/** Where the next character will appear while an answer streams. */
export function Caret() {
  return <span className="chat-caret" data-testid="caret" aria-hidden />;
}

interface Draw {
  host: Nodes | null;
  onLink: ((url: string) => void) | undefined;
}

async function copy(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/** "Copy" that says "Copied" for a moment. */
export function CopyButton({ text, label = "Copy", className = "chat-copy" }: { text: () => string; label?: string; className?: string }) {
  const [state, setState] = useState<"idle" | "done" | "failed">("idle");
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    };
  }, []);

  return (
    <button
      type="button"
      className={className}
      data-testid="copy-button"
      data-state={state}
      onClick={() => {
        void copy(text()).then((ok) => {
          if (!mountedRef.current) return;
          setState(ok ? "done" : "failed");
          if (timerRef.current !== null) clearTimeout(timerRef.current);
          timerRef.current = setTimeout(() => {
            timerRef.current = null;
            if (mountedRef.current) setState("idle");
          }, 1500);
        });
      }}
    >
      {state === "done" ? <CheckIcon width={13} height={13} /> : <CopyIcon width={13} height={13} />}
      <span aria-live="polite">{state === "done" ? "Copied" : state === "failed" ? "Could not copy" : label}</span>
    </button>
  );
}

function CodeBlock({ node, caret }: { node: Code; caret: boolean }) {
  return (
    <div className="chat-codeblock" data-testid="code-block">
      <div className="chat-codeblock-head">
        <span>{node.lang || "text"}</span>
        <CopyButton text={() => node.value} />
      </div>
      <ScrollArea orientation="horizontal" size="small" className="chat-code-scroll">
        <pre className="chat-code"><code>{node.value}</code>{caret ? <Caret /> : null}</pre>
      </ScrollArea>
    </div>
  );
}

function inline(nodes: readonly PhrasingContent[], draw: Draw): ReactNode[] {
  return nodes.map((node, index) => {
    switch (node.type) {
      case "text":
        return node.value;
      case "strong":
        // oxlint-disable-next-line react/no-array-index-key -- Positions in one parsed text; a node keeps its place while the text grows.
        return <strong key={index}>{inline(node.children, draw)}</strong>;
      case "emphasis":
        // oxlint-disable-next-line react/no-array-index-key -- As above.
        return <em key={index}>{inline(node.children, draw)}</em>;
      case "delete":
        // oxlint-disable-next-line react/no-array-index-key -- As above.
        return <del key={index}>{inline(node.children, draw)}</del>;
      case "inlineCode":
        // oxlint-disable-next-line react/no-array-index-key -- As above.
        return <code key={index} className="chat-md-inline-code">{node.value}</code>;
      case "break":
        // oxlint-disable-next-line react/no-array-index-key -- As above.
        return <br key={index} />;
      case "link": {
        const href = safeLink(node.url);
        const words = inline(node.children, draw);
        // An address this page would not open is not a link: its words stay.
        // oxlint-disable-next-line react/no-array-index-key -- As above.
        if (!href || !draw.onLink) return <span key={index}>{words}</span>;
        return (
          // oxlint-disable-next-line react/no-array-index-key -- As above.
          <a key={index} className="chat-md-link" href={href} rel="noopener noreferrer" title={href} onClick={(event) => {
            // Never a navigation from the agent's words: the host is asked.
            event.preventDefault();
            draw.onLink!(href);
          }}>{words}</a>
        );
      }
      case "image":
        // No remote picture is loaded for the agent's words: its description stands for it.
        // oxlint-disable-next-line react/no-array-index-key -- As above.
        return <span key={index} className="chat-md-image">{node.alt || "image"}</span>;
      case "html":
        return node.value;
      default:
        return null;
    }
  });
}

function table(node: Table, key: number, draw: Draw): ReactNode {
  const [head, ...rows] = node.children;
  const columns = head?.children.length ?? 0;
  const cell = (cells: Table["children"][number], Tag: "th" | "td") =>
    Array.from({ length: Math.max(columns, cells.children.length) }, (_, at) => {
      const item = cells.children[at];
      const align = node.align?.[at] ?? undefined;
      // oxlint-disable-next-line react/no-array-index-key -- Columns of one row.
      return createElement(Tag, { key: at, style: align ? { textAlign: align } : undefined }, item ? [...inline(item.children, draw), draw.host === item ? <Caret key="caret" /> : null] : null);
    });
  return (
    <ScrollArea
      key={key}
      orientation="horizontal"
      size="small"
      className="chat-md-table" /* wide table scrolls inside the message with Pika ScrollArea */
    >
      <table>
        {head ? <thead><tr>{cell(head, "th")}</tr></thead> : null}
        <tbody>
          {rows.map((row, at) => (
            // oxlint-disable-next-line react/no-array-index-key -- Rows of one table, in order.
            <tr key={at}>{cell(row, "td")}</tr>
          ))}
        </tbody>
      </table>
    </ScrollArea>
  );
}

function blocks(nodes: readonly RootContent[], draw: Draw): ReactNode[] {
  return nodes.map((node, index) => {
    const caret = draw.host === node ? <Caret key="caret" /> : null;
    switch (node.type) {
      case "paragraph":
        // oxlint-disable-next-line react/no-array-index-key -- A block keeps its place while the text grows.
        return <p key={index} className="chat-md-p">{inline(node.children, draw)}{caret}</p>;
      case "heading":
        // A message is not a document: three sizes are enough.
        return createElement(`h${Math.min(node.depth + 2, 5)}`, { key: index, className: "chat-md-heading", "data-depth": node.depth }, inline(node.children, draw), caret);
      case "list": {
        const listTag = node.ordered ? "ol" : "ul";
        const listProps = {
          key: index,
          className: node.ordered ? "chat-md-olist" : "chat-md-list",
          ...(node.ordered && node.start && node.start !== 1 ? { start: node.start } : {}),
        };
        return createElement(
          listTag,
          listProps,
          node.children.map((item, at) => (
            // oxlint-disable-next-line react/no-array-index-key -- Items of one list, in order.
            <li key={at} className={typeof item.checked === "boolean" ? "chat-md-li chat-md-task" : "chat-md-li"}>
              {typeof item.checked === "boolean" ? <span className="chat-md-check" role="img" aria-label={item.checked ? "done" : "not done"}>{item.checked ? "☑" : "☐"}</span> : null}
              {item.children.length === 1 && item.children[0]!.type === "paragraph"
                ? [...inline(item.children[0]!.children, draw), draw.host === item.children[0] ? <Caret key="caret" /> : null]
                : blocks(item.children, draw)}
            </li>
          )),
        );
      }
      case "code":
        // oxlint-disable-next-line react/no-array-index-key -- As above.
        return <CodeBlock key={index} node={node} caret={draw.host === node} />;
      case "blockquote":
        // oxlint-disable-next-line react/no-array-index-key -- As above.
        return <blockquote key={index} className="chat-md-quote">{blocks(node.children, draw)}</blockquote>;
      case "thematicBreak":
        // oxlint-disable-next-line react/no-array-index-key -- As above.
        return <hr key={index} className="chat-md-rule" />;
      case "table":
        return table(node, index, draw);
      case "html":
        // oxlint-disable-next-line react/no-array-index-key -- As above.
        return <p key={index} className="chat-md-p">{node.value}</p>;
      default:
        return null;
    }
  });
}

export interface MarkdownProps {
  text: string;
  open?: boolean;
  caret?: boolean;
  onLink?: ((url: string) => void) | undefined;
}

export const Markdown = memo(function Markdown({ text, open = false, caret = false, onLink }: MarkdownProps) {
  const ast = useMemo(() => toMarkdownAst(text, open), [text, open]);
  const host = useMemo(() => (caret ? caretHost(ast) : null), [ast, caret]);
  return <div className="chat-md" data-testid="markdown">{blocks(ast.children, { host, onLink })}</div>;
});
