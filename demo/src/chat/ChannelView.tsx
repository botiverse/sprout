/**
 * One viewer of the channel: its own connection to demo-server, its own copy of the
 * message log (chatStore), its own surfaces, the timeline and the composer. The page
 * shows one ("You") or two side by side ("You" and "Teammate"): two real clients of the
 * same server, so what one changes in an interface reaches the other as it would reach
 * another person.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import {
  Avatar,
  AvatarFallback,
  Banner,
  BannerAction,
  BannerDescription,
  BannerTitle,
  Button,
  Composer,
  ComposerActions,
  ComposerInput,
  ComposerMeta,
  ComposerRoot,
  ComposerSubmit,
  ComposerToolbar,
  EmptyState,
  EmptyStateContent,
  EmptyStateDescription,
  EmptyStateIcon,
  EmptyStateTitle,
  MessageList,
  MessageListDateDivider,
  MessageListNotice,
  Skeleton,
  Switch,
  toast,
} from "@botiverse/raft-ui";
import { createSourceStream } from "@genui/renderer-react";
import type { SproutHostAdapters } from "@genui/renderer-react";
import type { Prepared } from "@genui/session";
import type { ChatAgentMessage, ChatSendResponse, ServerEvent } from "../../../demo-server/src/wire";
import { ServerConnection, ServerError } from "../serverClient";
import type { ConnectionStatus, Transport } from "../serverClient";
import { EMPTY_CHAT, agentActivity, applySent, reduceChat } from "./chatStore";
import type { ChatState } from "./chatStore";
import { SUGGESTIONS, composerKey, composerStatus, deliveryOf, newClientMessageId } from "./composer";
import { sendFailure } from "./errors";
import type { Notice } from "./errors";
import { AlertIcon, ArrowDownIcon, SendIcon, SproutIcon, StopIcon } from "./icons";
import { MessageRow } from "./MessageRow";
import { StickToEnd } from "./scrollStick";
import { FeedRegistry } from "./surfaceFeed";

/** The demo's one channel. Every message's interface is its own surface inside this scope. */
export const CHANNEL_SCOPE = "channel-generative-ui";
export const CHANNEL_NAME = "generative-ui";
/** Interfaces kept running per viewer; older ones rest until opened (the page's guest budget). */
const LIVE_BLOCKS = 8;
/** This tab's viewers. A claim, not an account: the demo has none. */
const TAB = Math.random().toString(36).slice(2, 8);

export interface ServerInfo {
  link: ConnectionStatus;
  detail?: string;
  transport: Transport;
  provider: string | null;
  model: string | null;
  hasToken: boolean;
}

export interface ChannelViewProps {
  role: "you" | "mate";
  engine: Prepared | null;
  /** Shown as a strip above the timeline when two viewers are side by side. */
  split: boolean;
  streaming: boolean;
  onStreaming(on: boolean): void;
  onServer?(info: ServerInfo): void;
}

interface PendingLink {
  url: string;
  from: "link" | "guest";
}

export function ChannelView({ role, engine, split, streaming, onStreaming, onServer }: ChannelViewProps) {
  const viewerId = `${role}-${TAB}`;
  const [connection] = useState(() => new ServerConnection());
  const [registry] = useState(() => new FeedRegistry(() => createSourceStream()));
  const [chat, setChat] = useState<ChatState>(EMPTY_CHAT);
  const chatRef = useRef(chat);
  const [link, setLink] = useState<{ status: ConnectionStatus; detail?: string }>({ status: connection.token ? "connecting" : "no-token" });
  const [transport, setTransport] = useState(connection.transport);
  const [health, setHealth] = useState<{ provider: string; model: string | null } | null>(null);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [pendingLink, setPendingLink] = useState<PendingLink | null>(null);
  const lastAttempt = useRef<{ text: string; id: string } | null>(null);

  /** Every change of the log goes through here, outside React's render: the surfaces'
   *  stream handles are fed first, then the page is told. */
  const put = useCallback((next: ChatState) => {
    if (next === chatRef.current) return;
    chatRef.current = next;
    registry.sync(next.messages, next.epoch);
    setChat(next);
  }, [registry]);

  useEffect(() => connection.onTransport(setTransport), [connection]);
  useEffect(() => {
    if (!connection.token) return;
    const onEvent = (event: ServerEvent) => {
      // A (re)connect: who answers may have changed with the server.
      if (event.type === "hello") connection.request<{ provider: string; model: string | null }>("GET", "/api/health").then(setHealth, () => undefined);
      put(reduceChat(chatRef.current, event));
    };
    return connection.connect(CHANNEL_SCOPE, viewerId, onEvent, (status, detail) => {
      setLink({ status, ...(detail ? { detail } : {}) });
      if (status === "live") setNotice((held) => (held?.place === "banner" ? null : held));
    });
  }, [connection, put, viewerId]);
  useEffect(() => {
    onServer?.({ link: link.status, ...(link.detail ? { detail: link.detail } : {}), transport, provider: health?.provider ?? null, model: health?.model ?? null, hasToken: connection.token !== null });
  }, [onServer, link, transport, health, connection]);

  // ---- the timeline's scroll --------------------------------------------------------------
  const listRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const [stick] = useState(() => new StickToEnd());
  const [away, setAway] = useState<{ stuck: boolean; unseen: number }>({ stuck: true, unseen: 0 });
  const count = chat.messages.length;
  const countRef = useRef(count);
  countRef.current = count;
  const report = useCallback(() => setAway((held) => (held.stuck === stick.stuck && held.unseen === stick.unseen ? held : { stuck: stick.stuck, unseen: stick.unseen })), [stick]);
  const follow = useCallback(() => {
    const list = listRef.current;
    if (!list) return;
    const to = stick.onContent(list, countRef.current);
    // At once, whatever scroll behaviour the list has: an animated move would still be on
    // its way when the next piece of a streamed block arrives.
    if (to !== null && Math.abs(list.scrollTop - to) > 1) list.scrollTo({ top: to, behavior: "instant" });
    report();
  }, [stick, report]);
  useLayoutEffect(follow, [follow, chat.messages, chat.loaded]);
  // A block that grows (a streamed interface, an opened disclosure) is new content too, and
  // so is a list that got shorter (a banner, a taller composer). Observed from a ref
  // callback: the list may put its content in the page after this component's effects ran.
  const observer = useRef<ResizeObserver | null>(null);
  const observe = useCallback((element: HTMLElement | null, which: "list" | "content") => {
    if (which === "list") listRef.current = element as HTMLDivElement | null;
    else contentRef.current = element as HTMLDivElement | null;
    if (typeof ResizeObserver === "undefined") return;
    observer.current ??= new ResizeObserver(() => follow());
    observer.current.disconnect();
    if (listRef.current) observer.current.observe(listRef.current);
    if (contentRef.current) observer.current.observe(contentRef.current);
  }, [follow]);
  const setList = useCallback((element: HTMLDivElement | null) => observe(element, "list"), [observe]);
  const setContent = useCallback((element: HTMLDivElement | null) => observe(element, "content"), [observe]);
  useEffect(() => () => observer.current?.disconnect(), []);
  const toEnd = useCallback(() => {
    const list = listRef.current;
    if (!list) return;
    list.scrollTo({ top: stick.toEnd(list), behavior: "instant" });
    report();
  }, [stick, report]);
  // Whose scroll it is: the reader's hand was on the list a moment ago (or still holds its scrollbar).
  const hand = useRef(0);
  const touched = useCallback(() => void (hand.current = Math.max(hand.current, performance.now() + 700)), []);
  // A press beside the messages is the list's scrollbar being held; a press on a message
  // (a button of an interface) is not the reader scrolling.
  const held = useCallback((event: { target: EventTarget | null }) => {
    if (event.target instanceof Node && contentRef.current?.contains(event.target)) return;
    hand.current = Infinity;
    window.addEventListener("pointerup", () => void (hand.current = performance.now() + 700), { once: true });
  }, []);
  const onJump = useCallback((messageId: string) => {
    stick.leave();
    report();
    contentRef.current?.querySelector(`[data-message-id="${CSS.escape(messageId)}"]`)?.scrollIntoView({ block: "center", behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  }, [stick, report]);

  // ---- sending ----------------------------------------------------------------------------
  const activity = agentActivity(chat);
  const status = composerStatus({ hasToken: connection.token !== null, link: link.status, agentBusy: activity.busy, sending, text: draft });
  const send = useCallback(async (text: string) => {
    // The same text again after a failure is the same message: the server keeps the id.
    const attempt = lastAttempt.current?.text === text ? lastAttempt.current : { text, id: newClientMessageId() };
    lastAttempt.current = attempt;
    setSending(true);
    setNotice(null);
    try {
      const sent = await connection.request<ChatSendResponse>("POST", "/api/chat/send", { viewerId, scopeId: CHANNEL_SCOPE, clientMessageId: attempt.id, text, delivery: deliveryOf(streaming) });
      lastAttempt.current = null;
      setDraft("");
      stick.stuck = true;
      put(applySent(chatRef.current, sent));
    } catch (error) {
      const failure = sendFailure(error instanceof ServerError ? error : {});
      if (failure.place === "banner") setNotice(failure);
      else (failure.tone === "error" ? toast.error : toast.warning)(failure.title, { description: failure.description });
    } finally {
      setSending(false);
    }
  }, [connection, viewerId, streaming, put, stick]);
  const submit = () => {
    if (status.canSend) void send(draft.trim());
  };
  const stop = useCallback((message: ChatAgentMessage) => {
    connection.request("POST", `/api/generate/${encodeURIComponent(message.turnId)}/cancel`, {}).catch(() => toast.warning("Could not stop the answer", { description: "It may have finished already, or the server can't be reached." }));
  }, [connection]);

  // ---- what every block of this viewer shares -----------------------------------------------
  const host = useMemo<SproutHostAdapters>(() => ({
    // Nothing remote is loaded for a generated interface, and a link only asks.
    resolveResource: () => null,
    openLink: (url, info) => setPendingLink({ url, from: info.from }),
  }), []);
  const byId = useMemo(() => new Map(chat.messages.map((m) => [m.id, m])), [chat.messages]);
  const replies = useMemo(() => {
    const map = new Map<string, ChatAgentMessage[]>();
    for (const m of chat.messages) {
      if (m.kind !== "agent" || m.cause.kind !== "action") continue;
      const list = map.get(m.cause.messageId) ?? [];
      list.push(m);
      map.set(m.cause.messageId, list);
    }
    return map;
  }, [chat.messages]);
  const liveIds = useMemo(() => new Set(chat.messages.filter((m) => m.kind === "agent" && m.surface !== null).slice(-LIVE_BLOCKS).map((m) => m.id)), [chat.messages]);
  const NO_REPLIES = useMemo<ChatAgentMessage[]>(() => [], []);

  const scripted = health?.provider === "scripted";
  const empty = chat.loaded && count === 0;
  let banner: ReactNode = null;
  if (!connection.token) {
    banner = (
      <Banner status="info" size="sm" className="chat-banner" data-testid="banner-no-token">
        <BannerTitle>This page was opened without the demo's access link</BannerTitle>
        <BannerDescription>You can look around, but nothing can be sent or saved. Open the address the server printed when it started (it ends in <code>#token=…</code>).</BannerDescription>
      </Banner>
    );
  } else if (link.status === "unreachable") {
    const auth = /token/i.test(link.detail ?? "");
    banner = (
      <Banner status="warning" size="sm" className="chat-banner" data-testid="banner-unreachable">
        <BannerTitle>{auth ? "This link's access token was not accepted" : "Can't reach the demo server"}</BannerTitle>
        <BannerDescription>{auth ? "The server may have been restarted with a new token. Open the page again with the address it printed." : "Trying again by itself. What you see is the last known state; nothing new is saved until it is back."}</BannerDescription>
      </Banner>
    );
  } else if (notice) {
    banner = (
      <Banner status="warning" size="sm" className="chat-banner" data-testid="banner-notice">
        <BannerTitle>{notice.title}</BannerTitle>
        <BannerDescription>{notice.description}</BannerDescription>
        <BannerAction><Button variant="ghost" size="md" onClick={() => setNotice(null)}>Dismiss</Button></BannerAction>
      </Banner>
    );
  }

  const placeholder = `Message #${CHANNEL_NAME}`;
  return (
    <section className="chat-pane" data-testid={`pane-${role}`} data-loaded={chat.loaded ? "" : undefined} aria-label={role === "you" ? "Your view of the channel" : "Teammate's view of the channel"}>
      {split ? (
        <div className="chat-pane-title">
          <Avatar size="2xs" type="human"><AvatarFallback>{role === "you" ? "Y" : "T"}</AvatarFallback></Avatar>
          <b>{role === "you" ? "You" : "Teammate"}</b>
          <span>{role === "you" ? "your view" : "a second viewer of the same channel, as another person would see it"}</span>
        </div>
      ) : null}
      {banner}
      <div className="chat-timeline" onPointerDown={held}>
        <MessageList ref={setList} onWheel={touched} onTouchMove={touched} onKeyDown={touched} onScroll={() => {
          if (listRef.current) stick.onScroll(listRef.current, performance.now() < hand.current);
          report();
        }} aria-busy={!chat.loaded && connection.token !== null} data-testid="timeline">
          <div className="chat-column" ref={setContent}>
            {connection.token !== null && !chat.loaded ? (
              <div className="chat-skeleton" data-testid="skeleton" aria-hidden>
                {[0, 1, 2].map((n) => (
                  <div key={n} className="chat-skeleton-row">
                    <Skeleton variant="circle" className="size-9 shrink-0" />
                    <div className="chat-skeleton-lines">
                      <Skeleton variant="line" className="h-3 w-32" />
                      <Skeleton variant="line" className={n === 1 ? "h-3 w-3/5" : "h-3 w-4/5"} />
                      {n === 1 ? <Skeleton variant="block" className="h-24 w-full" /> : null}
                    </div>
                  </div>
                ))}
              </div>
            ) : null}
            {empty || connection.token === null ? (
              <EmptyState className="chat-empty" data-testid="empty-state">
                <EmptyStateContent>
                  <EmptyStateIcon><SproutIcon width={24} height={24} /></EmptyStateIcon>
                  <EmptyStateTitle>This is the start of #{CHANNEL_NAME}</EmptyStateTitle>
                  <EmptyStateDescription>
                    Ask for a small tool and the agent answers with a working interface, drawn right in its message. What you do in it is saved and shared with everyone in the channel, and its buttons can call the agent back.
                  </EmptyStateDescription>
                </EmptyStateContent>
              </EmptyState>
            ) : null}
            {count > 0 ? (
              <>
                <div className="chat-start"><MessageListNotice>Beginning of #{CHANNEL_NAME}</MessageListNotice></div>
                <MessageListDateDivider><time dateTime={new Date(chat.messages[0]!.at).toISOString().slice(0, 10)}>{new Intl.DateTimeFormat(undefined, { dateStyle: "long" }).format(chat.messages[0]!.at)}</time></MessageListDateDivider>
              </>
            ) : null}
            {chat.messages.map((message) => (
              <MessageRow
                // The log's epoch is in the key: a message id that comes again from ANOTHER log
                // (chatStore) is another row, so the old one's surface, guest instance and
                // coordinator are disposed and nothing of it is reused.
                key={`${chat.epoch}:${message.id}`}
                message={message}
                replies={replies.get(message.id) ?? NO_REPLIES}
                origin={message.kind === "agent" && message.cause.kind === "action" ? ((byId.get(message.cause.messageId) as ChatAgentMessage | undefined) ?? null) : null}
                input={registry.input(message.id)}
                engine={engine}
                connection={connection}
                viewerId={viewerId}
                host={host}
                autoLive={liveIds.has(message.id)}
                onJump={onJump}
              />
            ))}
            <div className="chat-end" aria-hidden />
          </div>
        </MessageList>
        {away.stuck ? null : (
          <div className="chat-jump">
            <Button variant="outline" size="md" onClick={toEnd} data-testid="jump-latest"><ArrowDownIcon width={14} height={14} />{away.unseen > 0 ? `${away.unseen} new ${away.unseen === 1 ? "message" : "messages"}` : "Jump to latest"}</Button>
          </div>
        )}
      </div>
      <div className="chat-footer">
        <div className="chat-column">
          {pendingLink ? (
            <Banner status="info" size="sm" className="chat-linkbar" data-testid="link-bar">
              <BannerTitle>An interface wants to open a link</BannerTitle>
              <BannerDescription><code>{pendingLink.url}</code></BannerDescription>
              <BannerAction>
                <Button variant="ghost" size="md" onClick={() => setPendingLink(null)}>Don't open</Button>
                <Button variant="default" size="md" onClick={() => {
                  window.open(pendingLink.url, "_blank", "noopener,noreferrer");
                  setPendingLink(null);
                }}>Open in a new tab</Button>
              </BannerAction>
            </Banner>
          ) : null}
          {empty && connection.token !== null ? (
            <div className="chat-suggestions" data-testid="suggestions">
              {SUGGESTIONS.map((text) => (
                <Button key={text} variant="outline" size="md" disabled={status.disabled || activity.busy || link.status !== "live"} onClick={() => void send(text)}>{text}</Button>
              ))}
            </div>
          ) : null}
          <ComposerRoot onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}>
            <Composer>
              <ComposerInput
                aria-label={placeholder}
                placeholder={status.disabled && connection.token === null ? "Open the page with its access link to write here" : placeholder}
                data-testid="composer-input"
                value={draft}
                disabled={status.disabled}
                rows={1}
                onChange={(event) => setDraft(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (composerKey({ key: event.key, shiftKey: event.shiftKey, altKey: event.altKey, isComposing: event.nativeEvent.isComposing, keyCode: event.keyCode }) !== "send") return;
                  event.preventDefault();
                  submit();
                }}
              />
              <ComposerToolbar>
                <ComposerActions>
                  <label className="chat-switch" title="On: the answer appears while the model writes it and its interface is drawn progressively. Off: the whole answer appears at once and its interface is drawn in one step.">
                    <Switch checked={streaming} onCheckedChange={(on) => onStreaming(on)} aria-label="Streaming" data-testid="streaming-switch" />
                    <span>Streaming</span>
                  </label>
                </ComposerActions>
                <ComposerMeta>
                  {activity.stoppable ? <Button type="button" variant="outline" size="md" data-testid="stop-button" onClick={() => stop(activity.stoppable!)}><StopIcon width={14} height={14} />Stop</Button> : null}
                  <ComposerSubmit size="icon-md" aria-label="Send" data-testid="send-button" disabled={!status.canSend}><SendIcon /></ComposerSubmit>
                </ComposerMeta>
              </ComposerToolbar>
            </Composer>
          </ComposerRoot>
          <div className="chat-reason" data-testid="composer-reason" aria-live="polite">
            {status.reason ? <><AlertIcon width={12} height={12} />{status.reason}</> : scripted ? <span data-testid="scripted-note">Scripted server, no model: it answers <q>to-do list</q>, <q>checklist</q> and <q>counter</q> with canned interfaces.</span> : <span>Enter to send · Shift+Enter for a new line{streaming ? "" : " · one-shot answers"}</span>}
          </div>
        </div>
      </div>
    </section>
  );
}
