/** One message of the timeline: a person's, or the agent's with its interface where the fence was. */
import { memo, useMemo } from "react";
import {
  Avatar,
  AvatarBadge,
  AvatarFallback,
  AvatarImage,
  Badge,
  MessageItem,
  MessageItemAvatarSlot,
  MessageItemBody,
  MessageItemContent,
  MessageItemHeader,
  MessageItemInlineStatus,
  MessageItemSender,
  MessageItemSenderBadges,
  MessageItemSenderGroup,
  MessageItemTime,
} from "@botiverse/raft-ui";
import type { SproutHostAdapters } from "@genui/renderer-react";
import type { Prepared } from "@genui/session";
import type { ChatAgentMessage, ChatMessage } from "../../../demo-server/src/wire";
import type { ServerConnection } from "../serverClient";
import { ChatBlock } from "./ChatBlock";
import { authorOf } from "./chatStore";
import { AGENT_AVATAR, AlertIcon, ReplyIcon } from "./icons";
import { CopyButton, Markdown } from "./Markdown";
import { plainText, toMarkdownAst } from "./markdown";
import { Prose } from "./Prose";
import { cutSegments, proseOf, splitMessage } from "./prose";
import type { FeedInput } from "./surfaceFeed";
import { useReveal } from "./useReveal";

const clock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const full = new Intl.DateTimeFormat(undefined, { dateStyle: "full", timeStyle: "medium" });
export const timeOf = (at: number): string => clock.format(at);

function Time({ at }: { at: number }) {
  return <MessageItemTime dateTime={new Date(at).toISOString()} title={full.format(at)}>{timeOf(at)}</MessageItemTime>;
}

export interface MessageRowProps {
  message: ChatMessage;
  /** Agent message with an interface: the replies to actions that came from it. */
  replies: readonly ChatAgentMessage[];
  /** A reply: the message whose interface the action came from. */
  origin: ChatAgentMessage | null;
  input: FeedInput;
  engine: Prepared | null;
  connection: ServerConnection;
  viewerId: string;
  host: SproutHostAdapters;
  autoLive: boolean;
  onJump(messageId: string): void;
  /** A link in the agent's words was pressed: the page decides (it asks the reader). */
  onLink?: ((url: string) => void) | undefined;
}

/** There from the moment a message is sent until the first word of the answer is visible. */
function Typing({ label }: { label: string }) {
  return (
    <div className="chat-typing" role="status" data-testid="typing">
      <span className="chat-typing-dots" aria-hidden><i /><i /><i /></span>
      <span className="chat-typing-label">{label}</span>
    </div>
  );
}

const STATUS_WORD: Record<ChatAgentMessage["status"], string | null> = { queued: "Waiting…", running: "Writing…", done: null, cancelled: "Stopped", failed: "Failed" };

function AgentBody({ message, replies, origin, input, engine, connection, viewerId, host, autoLive, onJump, onLink }: MessageRowProps & { message: ChatAgentMessage }) {
  const open = message.status === "running" || message.status === "queued";
  const segments = useMemo(() => splitMessage(message.text, !open), [message.text, open]);
  // One-shot: nothing of the answer is shown until all of it is there, then all of it at once.
  const held = message.delivery === "oneshot" && open;
  // Streamed: the words are revealed at a smooth pace behind the network (useReveal). The
  // interface is NOT paced by this: its source goes to the surface as it arrives (surfaceFeed).
  const prose = useMemo(() => proseOf(segments), [segments]);
  const revealed = useReveal(held ? "" : prose, open && message.delivery === "stream", message.id);
  const view = useMemo(() => cutSegments(held ? [] : segments, revealed), [held, segments, revealed]);
  const shown = view.segments;
  const revealing = !held && revealed < prose.length;
  // The caret stands where the next character comes: after the prose, not on an interface that is being drawn.
  const caretAt = (open || revealing) && message.delivery === "stream" ? view.tail : null;
  const typing = held ? "Working on the whole answer" : open && shown.length === 0 ? "Thinking" : null;
  const cause = message.cause;
  return (
    <div className="chat-agent-body" data-testid="agent-body" data-revealed={revealed} data-revealing={revealing ? "" : undefined}>
      {cause.kind === "action" ? (
        <div className="chat-context" data-testid="reply-context">
          <ReplyIcon width={13} height={13} />
          <span>
            Reply to <q>{cause.label}</q>, pressed by {authorOf(cause.actorId).name} in{" "}
            <button type="button" className="chat-link" onClick={() => onJump(cause.messageId)}>the interface{origin ? ` from ${timeOf(origin.at)}` : ""}</button>
          </span>
        </div>
      ) : null}
      {shown.map((segment, index) => {
        // oxlint-disable-next-line react/no-array-index-key -- Segments of one text, in order; a segment never moves.
        if (segment.kind === "prose") return <Markdown key={index} text={segment.text} open={(revealing || open) && index === shown.length - 1} caret={caretAt === index} onLink={onLink} />;
        if (message.surface && segment.index === 0) return <ChatBlock key="block" engine={engine} message={message} input={input} connection={connection} viewerId={viewerId} host={host} autoLive={autoLive} />;
        if (message.revises && segment.complete) {
          return (
            // oxlint-disable-next-line react/no-array-index-key -- As above.
            <div key={index} className="chat-note" data-testid="revision-note">
              Sent version {message.revises.sourceRevision} of that interface. It replaced the one in{" "}
              <button type="button" className="chat-link" onClick={() => onJump(message.revises!.messageId)}>the message above</button>; what was saved in it is kept.
            </div>
          );
        }
        // oxlint-disable-next-line react/no-array-index-key -- As above.
        return open ? null : <div key={index} className="chat-note">This answer carried another block that this page does not draw (one interface per message).</div>;
      })}
      {typing ? <Typing label={typing} /> : null}
      {!open && !revealing && prose.trim() ? (
        <div className="chat-actions" data-testid="message-actions">
          <CopyButton label="Copy" text={() => plainText(toMarkdownAst(prose)).trim()} />
        </div>
      ) : null}
      {message.status === "cancelled" ? (
        <div className="chat-notice" data-testid="message-notice" role="status"><AlertIcon width={14} height={14} />Stopped before the answer was finished.</div>
      ) : null}
      {message.status === "failed" ? (
        <div className="chat-notice" data-testid="message-notice" role="status"><AlertIcon width={14} height={14} />The agent could not finish this answer: {message.error ?? "the turn failed"}.</div>
      ) : null}
      {replies.length ? (
        <div className="chat-asked-list">
          {replies.map((reply) => (
            <div key={reply.id} className="chat-asked" data-testid="asked-line" data-status={reply.status}>
              <ReplyIcon width={13} height={13} />
              <span>
                {reply.cause.kind === "action" ? authorOf(reply.cause.actorId).name : "Someone"} asked the agent: <q>{reply.cause.kind === "action" ? reply.cause.label : ""}</q>
                {" · "}
                {reply.status === "queued" ? "waiting for the agent…" : reply.status === "running" ? "the agent is answering…" : reply.status === "failed" ? "the agent could not answer" : null}
                {reply.status === "done" ? <button type="button" className="chat-link" onClick={() => onJump(reply.id)}>answered at {timeOf(reply.at)}</button> : null}
              </span>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function Row(props: MessageRowProps) {
  const { message } = props;
  if (message.kind === "user") {
    const author = authorOf(message.actorId);
    return (
      <MessageItem data-testid="message" data-kind="user" data-message-id={message.id} data-pending={message.version === 0 ? "" : undefined}>
        <MessageItemAvatarSlot>
          <Avatar size="md" type="human"><AvatarFallback>{author.initials}</AvatarFallback></Avatar>
        </MessageItemAvatarSlot>
        <MessageItemContent>
          <MessageItemHeader>
            <MessageItemSenderGroup><MessageItemSender>{author.name}</MessageItemSender></MessageItemSenderGroup>
            <Time at={message.at} />
          </MessageItemHeader>
          <MessageItemBody><Prose text={message.text} /></MessageItemBody>
        </MessageItemContent>
      </MessageItem>
    );
  }
  const open = message.status === "running" || message.status === "queued";
  const word = message.status === "running" && message.delivery === "oneshot" ? "Working…" : STATUS_WORD[message.status];
  return (
    <MessageItem data-testid="message" data-kind="agent" data-message-id={message.id} data-status={message.status} data-delivery={message.delivery} data-cause={message.cause.kind} data-pending={message.version === 0 ? "" : undefined}>
      <MessageItemAvatarSlot>
        <Avatar size="md" type="agent">
          <AvatarImage src={AGENT_AVATAR} alt="" />
          <AvatarFallback>S</AvatarFallback>
          {open ? <AvatarBadge presence="busy" role="img" aria-label="Working" /> : null}
        </Avatar>
      </MessageItemAvatarSlot>
      <MessageItemContent>
        <MessageItemHeader>
          <MessageItemSenderGroup>
            <MessageItemSender>Sprout agent</MessageItemSender>
            <MessageItemSenderBadges><Badge appearance="outline">agent</Badge></MessageItemSenderBadges>
          </MessageItemSenderGroup>
          <Time at={message.at} />
          {word ? <MessageItemInlineStatus data-testid="message-status">{word}</MessageItemInlineStatus> : null}
        </MessageItemHeader>
        <MessageItemBody><AgentBody {...props} message={message} /></MessageItemBody>
      </MessageItemContent>
    </MessageItem>
  );
}

const sameList = (a: readonly unknown[], b: readonly unknown[]) => a.length === b.length && a.every((item, index) => item === b[index]);

export const MessageRow = memo(Row, (a, b) => a.message === b.message && a.origin === b.origin && a.input === b.input && a.engine === b.engine && a.connection === b.connection && a.viewerId === b.viewerId && a.host === b.host && a.autoLive === b.autoLive && a.onJump === b.onJump && a.onLink === b.onLink && sameList(a.replies, b.replies));
